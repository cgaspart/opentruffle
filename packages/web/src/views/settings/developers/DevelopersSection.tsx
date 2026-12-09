import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { Panel, SectionHeader } from '../ui';

/**
 * Settings → Coding agents (§1.6 D9/D10, `truffile load`): how to give Claude Code or Codex the
 * opentruffle skills (`ot load all`), connect them to this box's MCP server, and build and
 * redeploy apps (`ot apps deploy --update`). Everything here is text to copy; the commands run
 * on the computer where the agent runs.
 */

export interface AgentSetup {
  login: string;
  load: string;
  claudeMcp: string;
  codexToml: string;
  prompt: string;
  apps: string;
}

/** The setup commands for a box reached at `origin` (the PWA's own origin). */
export function agentSetup(origin: string): AgentSetup {
  const url = origin.replace(/\/+$/, '');
  return {
    login: `ot login ${url}`,
    load: 'ot load all          # skills for Claude Code and Codex, and example apps\not load skills --project   # or: only into this project (.claude/skills, .codex/skills)',
    claudeMcp: `claude mcp add --transport http opentruffle ${url}/mcp --header "Authorization: Bearer $OT_API_KEY"`,
    codexToml: `[mcp_servers.opentruffle]\nurl = "${url}/mcp"\nbearer_token_env_var = "OT_API_KEY"`,
    prompt: [
      `Set yourself up to work with my opentruffle box at ${url}.`,
      `1. Check that the \`ot\` CLI works (\`ot --version\`). If I am not logged in (\`ot whoami --json\` exits 3), ask me to run \`ot login ${url}\`; never ask for my passphrase.`,
      '2. Run `ot load skills --json` to install the opentruffle skills, then tell me to start a new session so you pick them up.',
      '3. From then on use the opentruffle-convo, -apps, -ops and -api skills, always with `--json`, and never approve tool calls or change the box unless I ask.',
    ].join('\n'),
    apps: [
      'ot load examples                    # ./opentruffle-examples/app-python',
      'ot apps create my-app               # scaffold a new app',
      'ot apps deploy ./my-app             # install it on the box',
      'ot apps deploy ./my-app --update    # redeploy new code, keep its accounts',
      'ot apps deploy ./my-app --replace   # reinstall when setup steps changed',
    ].join('\n'),
  };
}

function CodeBlock({ code, label, testId }: { code: string; label: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative" data-testid={testId}>
      <pre className="overflow-x-auto rounded-[16px] bg-accent-soft px-3.5 py-3 pr-20 font-mono text-[12.5px] leading-relaxed whitespace-pre text-ink">
        <code>{code}</code>
      </pre>
      <Button
        size="sm"
        className="absolute top-2 right-2"
        aria-label={`Copy ${label}`}
        onClick={() =>
          void navigator.clipboard
            ?.writeText(code)
            .then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
            .catch(() => setCopied(false))
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

export function DevelopersSection() {
  const s = agentSetup(typeof window === 'undefined' ? 'https://opentruffle.local:7443' : window.location.origin);
  return (
    <div data-testid="coding-agents">
      <SectionHeader
        title="Coding agents"
        description="Let Claude Code, Codex or another coding agent talk to this box, and build apps for it."
      />
      <Panel
        title="Install the skills"
        description="On the computer where your agent runs. The skills teach it the ot CLI, the API and how to build apps."
        testId="agent-skills"
      >
        <div className="flex flex-col gap-3">
          <CodeBlock code={s.login} label="sign-in command" />
          <CodeBlock code={s.load} label="skill install commands" />
          <p className="text-[13px] text-ink-3">
            Skills you edited are left alone unless you add <code className="font-mono">--force</code>. Run it again
            after an update to get the new versions.
          </p>
        </div>
      </Panel>
      <Panel
        title="Connect over MCP"
        description={
          <>
            Gives the agent tools to ask the assistant, search memory and schedule tasks. Use an API key with the mcp
            scope from{' '}
            <Link to="/settings/$section" params={{ section: 'account' }} className="text-accent underline">
              Account → API keys
            </Link>{' '}
            as <code className="font-mono">OT_API_KEY</code>.
          </>
        }
        testId="agent-mcp"
      >
        <div className="flex flex-col gap-3">
          <div>
            <h3 className="mb-1.5 text-[13.5px] font-medium text-ink-2">Claude Code</h3>
            <CodeBlock code={s.claudeMcp} label="Claude Code MCP command" testId="claude-mcp" />
          </div>
          <div>
            <h3 className="mb-1.5 text-[13.5px] font-medium text-ink-2">Codex (~/.codex/config.toml)</h3>
            <CodeBlock code={s.codexToml} label="Codex MCP config" testId="codex-mcp" />
          </div>
        </div>
      </Panel>
      <Panel title="Or let the agent do it" description="Paste this into a new agent session." testId="agent-prompt">
        <CodeBlock code={s.prompt} label="setup prompt" />
      </Panel>
      <Panel
        title="Build apps"
        description="Apps add tools and background tasks. Start from an example, then redeploy as you change it."
        testId="agent-apps"
      >
        <CodeBlock code={s.apps} label="app commands" />
      </Panel>
    </div>
  );
}
