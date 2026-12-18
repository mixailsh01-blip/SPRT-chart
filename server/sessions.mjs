import { createHmac } from 'node:crypto';

// Сессия не истекает по времени: вход действует, пока пользователь сам не выйдет (auth.logout)
// или пока запись сессии не удалена на сервере. Поле exp у старых записей игнорируется.
export function findSession(store, headers, _now = Date.now()) {
  const token = String(headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !store.secret) return null;
  const key = createHmac('sha256', store.secret).update('s:' + token).digest('hex');
  const session = store.sessions?.[key];
  return session ? { ...session, key } : null;
}
