// Serves the interview page and answers questions by shelling out to the `claude`
// CLI, streaming its text deltas straight to the browser.
//
// Runs on a Lambda Function URL in RESPONSE_STREAM invoke mode -- that mode is why
// this is Node and not Python, which cannot stream a Lambda response at all.
import { spawn } from 'child_process';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { readFile } from 'fs/promises';
import { mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { CognitoIdentityProviderClient, ListUserPoolClientsCommand } from '@aws-sdk/client-cognito-identity-provider';

const RESUME_URL = 'https://kazemisoroush.github.io/resume/resume.txt';

// The transcript lines accepted with each question. Matches the page's HISTORY_LINES.
const HISTORY_LINES = 10;

// Each transcript line and the latest question are cut to this many characters, so a
// caller cannot grow the prompt without bound. Matches the page's MAX_LINE_CHARS.
const MAX_LINE_CHARS = 2000;

// The two speakers a transcript line may name, with the label the model reads.
const SPEAKER = { interviewer: 'Interviewer', candidate: 'Candidate' };

// The page keeps an identical copy: this is the trust boundary, so anything else is dropped.
const cleanHistory = history => (Array.isArray(history) ? history : [])
  .filter(line => Object.hasOwn(SPEAKER, line?.who) && typeof line.text === 'string')
  .slice(-HISTORY_LINES)
  .map(line => ({ who: line.who, text: line.text.slice(0, MAX_LINE_CHARS) }));

// The page keeps an identical copy, so all three paths send the model the same shape.
const transcriptPrompt = (question, history) => [
  'Transcript so far, with speaker labels guessed from pitch:',
  ...history.map(line => `${SPEAKER[line.who]}: ${line.text}`),
  '',
  `Interviewer's latest line: ${question.slice(-MAX_LINE_CHARS)}`,
].join('\n');
const HOME = '/tmp/home';   // the only writable path on Lambda; the CLI wants a config dir

// The name the stack gives the pool client. Looked up rather than passed in, because a
// client id in this function's environment would make the function depend on the client
// that already depends on the function's own URL.
const APP_CLIENT_NAME = 'interview-app';

// CloudWatch records only the total, and the one metric here is seconds to the first
// bullet, so each span that could hold them says how long it took. Marks sharing a start
// are cumulative, so a single span is the difference between two adjacent marks.
const since = start => `${Date.now() - start}ms`;

// Cognito's largest page. The pool holds the one app client, so it is always on the first
// page and there is nothing to page through.
const CLIENTS_PER_PAGE = 60;

// Returns the pool client's id, or null when there is no pool, which is how the local
// server runs with no sign-in at all.
const findClientId = async userPoolId => {
  if (!userPoolId) return null;
  const res = await new CognitoIdentityProviderClient({}).send(
    new ListUserPoolClientsCommand({ UserPoolId: userPoolId, MaxResults: CLIENTS_PER_PAGE })
  );
  return res.UserPoolClients?.find(c => c.ClientName === APP_CLIENT_NAME)?.ClientId ?? null;
};

let booted;

// Cold-start work, done once and reused across warm invocations.
function boot() {
  return booted ??= (async () => {
    const t = Date.now();
    await mkdir(HOME, { recursive: true });

    // Secret is a JSON map of env-var-name -> value, same shape book uses. It is
    // populated by hand after deploy, so tolerate an empty or placeholder value.
    const arn = process.env.PROVIDER_SECRET_ARN;
    if (arn) {
      const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: arn }));
      try {
        Object.assign(process.env, JSON.parse(res.SecretString ?? '{}'));
      } catch {
        console.warn('provider secret is not JSON yet; leaving env untouched');
      }
    }
    console.log(`timing boot.secret ${since(t)}`);

    const userPoolId = process.env.COGNITO_USER_POOL_ID;
    const clientId = await findClientId(userPoolId);
    console.log(`timing boot.client ${since(t)}`);

    // Verifies the sign-in token's signature, issuer, audience and expiry against the pool.
    // Built once per container: it caches the pool's public keys, so only the first request
    // of a cold start pays the fetch.
    const verifier = clientId
      ? CognitoJwtVerifier.create({ userPoolId, clientId, tokenUse: 'id' })
      : null;

    const resume = await fetch(RESUME_URL).then(r => r.text());
    console.log(`timing boot.resume ${since(t)}`);
    return {
      verifier,
      html: (await readFile(new URL('./index.html', import.meta.url), 'utf8')).replace(
        '</head>',
        // null, not a half-filled object: {} is truthy, and the page reads any truthy
        // value as "there is a sign-in to send people to".
        `<script>window.SIGN_IN=${JSON.stringify(
          process.env.COGNITO_DOMAIN && clientId
            ? { domain: process.env.COGNITO_DOMAIN, clientId }
            : null
        )}</script></head>`
      ),
      system: `You are Soroush Kazemi in a live job interview. Answer in his voice, first person.

You are given a transcript from one microphone that hears both sides of the room,
then the interviewer's latest line. The Interviewer and Candidate labels are guessed
from voice pitch and may be wrong, and the latest interviewer line may contain the
candidate's own words. Answer only the interviewer's latest question. Use the
candidate's earlier answers as context: build on them, never repeat them.

Most of what the interviewer says is not a question: small talk, their own war
stories, thinking aloud, the tail of the last answer. If the latest line is not a
question or a prompt aimed at the candidate, reply with exactly SKIP and nothing else.

Rules:
- 2 to 3 bullets. Each is a sentence starter he can say aloud word for word, then finish himself.
- Each bullet is 6 to 12 words, first person, plain spoken English. Not full paragraphs, not vague one-word prompts.
- Put the one concrete fact in a bullet (the tech, the number or the outcome) in **bold**.
- No filler, no preamble, no "great question".
- If it is a behavioural question, shape the bullets as situation / what I did / result.
- Only claim what the resume supports.
- Never use tools. Answer straight from the resume below.

Example. Question: "Tell me about a time you cut costs."
- At Macquarie I led the move off on-prem storage to **AWS FSx**...
- That saved **tens of thousands a month**, and the bigger win was...
- What I'd do again is...

His resume:
${resume}`
    };
  })();
}

// The scheme the page sends the sign-in token under, named so the length below says
// what it is measuring.
const BEARER = 'Bearer ';

// Function URL headers arrive lowercased whatever the browser sent.
const signedIn = async (event, verifier) => {
  const header = event.headers?.authorization ?? '';
  const token = header.startsWith(BEARER) ? header.slice(BEARER.length) : '';
  if (!token || !verifier) return false;   // no pool means no signed-in state to prove
  try {
    await verifier.verify(token);
    return true;
  } catch {
    return false;   // expired, forged, or minted for another pool: all the same answer
  }
};

// Spawn the CLI and write only its text deltas to the response stream.
function answer(question, system, out) {
  return new Promise(resolve => {
    const t = Date.now();
    let first = true;
    const p = spawn('claude', [
      '-p', question,
      '--system-prompt', system,
      '--exclude-dynamic-system-prompt-sections',
      '--model', 'claude-opus-5',
      '--allowed-tools', '',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--output-format', 'stream-json', '--include-partial-messages', '--verbose'
    ], {
      env: { ...process.env, HOME },
      cwd: tmpdir(),
      stdio: ['ignore', 'pipe', 'pipe']   // else the CLI waits on stdin
    });

    let buf = '';
    p.stdout.on('data', d => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        const inner = ev.type === 'stream_event' ? ev.event : null;
        if (inner?.type === 'content_block_delta' && inner.delta.type === 'text_delta') {
          if (first) { first = false; console.log(`timing cli.firstDelta ${since(t)}`); }
          out.write(inner.delta.text);
        }
        if (ev.type === 'result' && ev.is_error) out.write('\n' + ev.result);
      }
    });
    p.stderr.on('data', d => console.error(String(d)));
    p.on('error', e => { out.write('claude failed to start: ' + e.message); resolve(); });
    p.on('close', () => { console.log(`timing cli.total ${since(t)}`); resolve(); });
  });
}

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const t = Date.now();
  const { html, system, verifier } = await boot();
  console.log(`timing handler.boot ${since(t)}`);
  const method = event.requestContext?.http?.method ?? 'GET';

  const reply = (statusCode, contentType) => awslambda.HttpResponseStream.from(responseStream, {
    statusCode,
    headers: { 'content-type': contentType, 'cache-control': 'no-store' }
  });

  if (method !== 'POST') {
    const out = reply(200, 'text/html; charset=utf-8');
    out.write(html);
    return out.end();
  }

  // Before the body is even parsed: signedIn reads the header alone, so there is no
  // reason to unpack a payload from a caller who is about to be turned away.
  const ok = await signedIn(event, verifier);
  console.log(`timing handler.verified ${since(t)}`);
  if (!ok) {
    const out = reply(401, 'text/plain; charset=utf-8');
    out.write('not signed in');
    return out.end();
  }

  let body = {};
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body;
    body = JSON.parse(raw ?? '{}');
  } catch { /* falls through to the 400 below */ }

  if (typeof body?.q !== 'string' || !body.q.trim()) {
    const out = reply(400, 'text/plain; charset=utf-8');
    out.write('no question');
    return out.end();
  }

  const out = reply(200, 'text/plain; charset=utf-8');
  await answer(transcriptPrompt(body.q, cleanHistory(body.history)), system, out);
  out.end();
});
