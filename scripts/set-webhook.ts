// npm run set-webhook -- https://<домен>
// Ставит вебхук с secret_token и нужными типами обновлений, задаёт меню команд. Ключи не печатает.
import { telegramApi } from '../src/tg/api.ts';

const base = process.argv[2];
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
if (!base || !token || !secret) {
  console.error('Нужно: адрес деплоя аргументом и TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET в окружении (.env.local).');
  process.exit(2);
}
const tg = telegramApi(token);
await tg.call('setWebhook', {
  url: `${base.replace(/\/$/, '')}/api/telegram`,
  secret_token: secret,
  allowed_updates: ['message', 'callback_query', 'poll_answer'],
  max_connections: 10,
});
await tg.call('setMyCommands', {
  scope: { type: 'all_group_chats' },
  commands: [
    { command: 'newcase', description: 'Открыть дело' },
    { command: 'begin', description: 'Начать партию' },
    { command: 'ask', description: 'Допрос' },
    { command: 'board', description: 'Доска' },
    { command: 'tokens', description: 'Жетоны и вопросы' },
    { command: 'link', description: 'Нить: /link E3 E7 подпись' },
    { command: 'time', description: 'Лента: /time E5 21:40' },
    { command: 'theory', description: 'Версия группы' },
    { command: 'suspend', description: 'Отстранение (с 4-го дня)' },
    { command: 'rules', description: 'Правила' },
  ],
});
await tg.call('setMyCommands', {
  scope: { type: 'all_private_chats' },
  commands: [
    { command: 'folder', description: 'Мои материалы' },
    { command: 'request', description: 'Запросы моей роли' },
    { command: 'accuse', description: 'Рапорт и обвинение' },
    { command: 'hint', description: 'Подсказка (следователь)' },
    { command: 'mole', description: 'Действия крота' },
    { command: 'archive', description: 'Копия из архива' },
    { command: 'leave', description: 'Выйти из партии' },
    { command: 'whoami', description: 'Мой Telegram id' },
    { command: 'rules', description: 'Правила' },
  ],
});
const info = await tg.call<{ url: string; pending_update_count: number; last_error_message?: string; allowed_updates?: string[] }>('getWebhookInfo', {});
console.log(`Вебхук: ${info.url}; ожидают ${info.pending_update_count}; типы: ${(info.allowed_updates ?? []).join(', ')}; ошибка: ${info.last_error_message ?? 'нет'}`);
