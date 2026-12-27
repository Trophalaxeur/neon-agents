// Operator alerts, same contract as the homelab backup jobs: an Uptime Kuma push monitor receives
// `status=up` after each healthy tick and `status=down` with the cause; a mail is a heads-up with a
// subject and a pointer, never a channel for decisions. Kuma also alerts when the pushes stop.
import { spawn } from 'node:child_process';

export interface Alerts {
  heartbeat(status: 'up' | 'down', message: string): Promise<void>;
  mail(subject: string, body: string): Promise<void>;
}

export const silentAlerts: Alerts = {
  heartbeat: async () => undefined,
  mail: async () => undefined,
};

export interface AlertConfig {
  kumaPushUrl?: string;
  mail?: { from: string; to: string; msmtp?: string };
}

function header(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

export function alertsFrom(config: AlertConfig | undefined, log: (event: string, fields?: Record<string, unknown>) => void): Alerts {
  if (!config) return silentAlerts;
  return {
    async heartbeat(status, message) {
      if (!config.kumaPushUrl) return;
      const url = new URL(config.kumaPushUrl);
      url.searchParams.set('status', status);
      url.searchParams.set('msg', message.slice(0, 200));
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) log('alert_push_failed', { status: response.status });
      } catch {
        // The push URL carries the monitor token: never log the URL or the error text.
        log('alert_push_failed');
      }
    },
    async mail(subject, body) {
      if (!config.mail) return;
      const { from, to, msmtp = '/usr/bin/msmtp' } = config.mail;
      const message = ['From: ' + header(from), 'To: ' + header(to), 'Subject: ' + header('[neon] ' + subject),
        'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\n');
      await new Promise<void>((resolve) => {
        const child = spawn(msmtp, ['--read-envelope-from', '-t'], { stdio: ['pipe', 'ignore', 'ignore'] });
        const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
        child.once('error', () => {
          clearTimeout(timer);
          log('alert_mail_failed');
          resolve();
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) log('alert_mail_failed', { code });
          resolve();
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(message);
      });
    },
  };
}
