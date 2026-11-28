// Answers interview questions with `claude -p`, so the app runs on the Claude Code
// subscription instead of API credits. Serves index.html from the same origin.
//
//   node server.mjs
//   tailscale serve --bg 8787      # -> https://<your-mac>.<tailnet>.ts.net
//
import { createServer } from 'http';
import { spawn } from 'child_process';
import { readFile } from 'fs/promises';
import { tmpdir } from 'os';

const PORT = 8787;
const CLAUDE = process.env.HOME + '/.local/bin/claude';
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

const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV.ANTHROPIC_API_KEY;
delete CLEAN_ENV.ANTHROPIC_AUTH_TOKEN;

const resume = await fetch(RESUME_URL).then(r => r.text());
const SYSTEM = `You are Soroush Kazemi in a live job interview. Answer in his voice, first person.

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
${resume}`;

createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/ask') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks)); } catch { /* falls through to the 400 below */ }
    const { q, history } = body ?? {};
    if (typeof q !== 'string' || !q.trim()) return res.writeHead(400).end('no question');
    console.log('Q:', q);
    const prompt = transcriptPrompt(q, cleanHistory(history));

    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    const p = spawn(CLAUDE, [
      '-p', prompt,
      '--system-prompt', SYSTEM,
      '--exclude-dynamic-system-prompt-sections',
      '--model', 'claude-opus-5',
      '--allowed-tools', '',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',  // connectors cost startup time
      '--output-format', 'stream-json', '--include-partial-messages', '--verbose'
    ], {
      // a set ANTHROPIC_API_KEY shadows the claude.ai login and bills credits instead.
      // it must be absent, not empty -- an empty value still wins its precedence slot.
      env: CLEAN_ENV,
      cwd: tmpdir(),                      // away from the repo, so no CLAUDE.md is loaded
      stdio: ['ignore', 'pipe', 'pipe']   // else it waits 3s for stdin
    });

    // forward just the text deltas, so the browser gets plain streaming prose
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
        if (inner?.type === 'content_block_delta' && inner.delta.type === 'text_delta')
          res.write(inner.delta.text);
        if (ev.type === 'result' && ev.is_error) res.write('\n' + ev.result);
      }
    });
    p.stdout.on('end', () => res.end());
    p.stderr.on('data', d => process.stderr.write(d));
    p.on('error', e => res.end('server: ' + e.message));
    req.on('close', () => p.kill());   // the page aborts an answer it ruled SKIP
    return;
  }

  const html = await readFile(new URL('./index.html', import.meta.url));
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
}).listen(PORT, () => console.log(`http://localhost:${PORT}`));
