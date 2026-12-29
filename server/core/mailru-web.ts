import type { Cdp } from './cdp.js';
import { obj, str } from './json.js';
import { openMailruSession } from './mailru-documents.js';
import { errorKind, log } from './log.js';
import { ApiError } from './errors.js';

export const cloudHome = 'https://cloud.mail.ru/home/';
// VK ID ignores "continue" here and returns to auth.mail.ru/inbox, which never
// initializes the Cloud session. Use the same callback as the Cloud sign-in form.
export const mailruLoginUrl =
  'https://account.mail.ru/login?' +
  new URLSearchParams({
    project: 'cloud',
    type: 'login',
    success_redirect: cloudHome,
    lang: 'ru',
  }).toString();
export type MailruCredentials = { email: string; password: string };

// Resolve a field only in the top-level Mail login flow. Bind the subsequent write to this
// exact DOM node so a navigation between commands cannot redirect the password to a new page.
const loginPage = `window === top && (
  (location.origin === 'https://account.mail.ru' && location.pathname === '/login') ||
  (['https://id.vk.ru', 'https://id.vk.com'].includes(location.origin) && location.pathname === '/auth')
)`;

async function submitField(cdp: Cdp, page: string, selector: string, value: string) {
  const passwordStep = selector.includes('password');
  const expression = `(() => {
    if (!(${loginPage})) return null;
    const field = document.querySelector('${selector}');
    return field?.form && field.offsetWidth && !field.disabled && !field.readOnly ? field : null;
  })()`;
  const deadline = Date.now() + 12000;
  let chosePassword = false;
  while (!cdp.closed && Date.now() < deadline) {
    const found = await cdp.send('Runtime.evaluate', { expression }, page, 3000).catch(() => null);
    const objectId = str(obj(found?.result).objectId);
    if (!objectId) {
      if (passwordStep && !chosePassword) {
        const choice = await cdp
          .send(
            'Runtime.evaluate',
            {
              expression: `(() => {
          if (!(${loginPage})) return false;
          const option = [...document.querySelectorAll('button, a, [role="button"]')].find(
            el => el.offsetWidth && /^(войти по паролю|ввести пароль|sign in with password)$/i.test(el.innerText?.trim())
          );
          if (!option) return false;
          option.click();
          return true;
        })()`,
              returnByValue: true,
            },
            page,
            3000,
          )
          .catch(() => null);
        chosePassword = obj(choice?.result).value === true;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
      continue;
    }
    try {
      // The form uses controlled inputs. Notify its change handler before pressing submit.
      const reply = await cdp.send(
        'Runtime.callFunctionOn',
        {
          objectId,
          functionDeclaration: `async function(value) {
          if (!(${loginPage}) || !this.isConnected || !this.matches('${selector}')) return false;
          // On slower hosts the first field appears before the login form is interactive.
          if (this.type !== 'password') await new Promise(resolve => setTimeout(resolve, 750));
          if (!this.isConnected || !this.form || !this.matches('${selector}')) return false;
          const form = this.form;
          this.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value);
          this.dispatchEvent(new Event('input', { bubbles: true }));
          for (let i = 0; i < 12; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (!this.isConnected || this.value !== value || !this.matches('${selector}')) return false;
            const button = form.querySelector('button[type="submit"]');
            if (button?.offsetWidth && !button.disabled) {
              button.click();
              return true;
            }
          }
          return false;
        }`,
          arguments: [{ value }],
          awaitPromise: true,
          returnByValue: true,
        },
        page,
        3000,
      );
      return obj(reply.result).value === true;
    } finally {
      await cdp.send('Runtime.releaseObject', { objectId }, page).catch(() => undefined);
    }
  }
  return false;
}

export async function fillMailru(cdp: Cdp, page: string, credentials: MailruCredentials) {
  if (await submitField(cdp, page, 'input#email, input[name="username"]', credentials.email))
    await submitField(cdp, page, 'input[type="password"]:not([autocomplete="new-password"])', credentials.password);
}

type Cookie = { domain: string; name: string; value: string; path: string; expires: number };

/** Read only the two cookies used by the manual form. Never return the browser jar to the client. */
export async function cloudCookies(cdp: Cdp, page: string) {
  const { cookies } = (await cdp.send('Network.getCookies', { urls: [cloudHome] }, page)) as { cookies: Cookie[] };
  const jar: Record<string, string> = {};
  for (const { domain, name, value, path, expires } of cookies) {
    if (path !== '/' || (expires >= 0 && expires * 1000 <= Date.now())) continue;
    if (
      !(name === 'Mpop' && domain === '.mail.ru') &&
      !(name === 'sdcs' && ['.cloud.mail.ru', 'cloud.mail.ru', '.mail.ru'].includes(domain))
    )
      continue;
    if (/^[\x21-\x7e]+$/.test(value) && !/[;"\\]/.test(value)) jar[name] = value;
  }
  return jar.Mpop ? jar : null;
}

export async function verifiedMailruExport(
  jar: Record<string, string>,
  request = fetch,
  destination?: 'inbox' | 'cloud' | 'other',
) {
  let status: number | undefined;
  try {
    await openMailruSession(jar, async (url, params) => {
      const response = await request(url, params);
      status = response.status;
      return response;
    });
  } catch (error) {
    log.warn({ status, destination, sdcs: !!jar.sdcs, ...errorKind(error) }, 'Mail.ru Cloud session check failed');
    if (status === 429)
      throw new ApiError(429, 'mailru_limited', 'Облако Mail.ru ограничило число запросов. Повторите вход позже.');
    const reason = !status
      ? 'Сервер панели не получил ответ от Облака Mail.ru.'
      : status === 200
        ? 'Облако Mail.ru не выдало токен сессии.'
        : 'Облако Mail.ru не подтвердило вход (HTTP ' + status + ').';
    throw new ApiError(502, 'mailru_session_failed', reason + ' Повторите вход или загрузите cookies вручную.');
  }
  const lines = [['.mail.ru', 'Mpop', jar.Mpop]];
  if (jar.sdcs) lines.push(['.cloud.mail.ru', 'sdcs', jar.sdcs]);
  return lines.map(([domain, name, value]) => [domain, 'TRUE', '/', 'TRUE', '0', name, value].join('\t')).join('\n');
}
