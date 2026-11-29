import { config } from './config.mjs';
import { log } from './logger.mjs';

const TG_API = 'https://api.telegram.org';

async function sendTelegram(text) {
  if (!config.telegramBotToken || !config.telegramChatId) return false;
  try {
    const res = await fetch(`${TG_API}/bot${config.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: config.telegramChatId,
        text,
        parse_mode: 'HTML'
      }),
      signal: AbortSignal.timeout(10000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function notify(title, message) {
  const level = config.notifyLevel;
  if (level === 'off') return;
  const isTrade = title && /BUY|SELL|TP|STOP|TRAIL|STUCK|KILL/i.test(title);
  if (level === 'trades' && !isTrade) return;
  if (level === 'errors' && !/error|stuck|kill/i.test(title + ' ' + message)) return;
  const text = `<b>${title}</b>\n${message}`;
  const ok = await sendTelegram(text);
  if (ok) log.info(`[notify] telegram sent: ${title}`);
}
