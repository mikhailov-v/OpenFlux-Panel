import { randomUUID } from 'node:crypto';
import { Session, YandexError, findValue, scriptJson, safeUrl, type Identity } from './session.js';
import { idText, isObject, list, num, obj, parseOutside, str } from '../json.js';
import type { YandexResource, YandexTransport } from '../../../shared/yandex.js';
export type { YandexTransport };
export type Resource = YandexResource;
const meeting = /^https:\/\/telemost(?:\.360)?\.yandex\.ru\/j\/[0-9]{10,64}$/;
export class Resources {
  constructor(
    private session: Session,
    private user: Identity,
    private progress: (step: string, known?: Partial<Resource>) => void = () => {},
    private guestFactory = () => new Session(),
  ) {}
  /** Fails unless a service answers for the account the job was started with. */
  private verify(value: unknown) {
    const user = obj(value),
      login = str(user.login);
    if (
      login === undefined ||
      login.toLowerCase().replace(/@yandex\.ru$/, '') !== this.user.login.toLowerCase().replace(/@yandex\.ru$/, '') ||
      (user.uid !== undefined && idText(user.uid) !== this.user.uid)
    )
      throw new YandexError('Сервис Яндекса вернул другой аккаунт');
  }
  async create(transport: YandexTransport, name: string): Promise<Resource> {
    if (!name.trim() || name.length > 120 || /[\x00-\x1f\x7f/\\]/.test(name))
      throw new YandexError('Укажите название ресурса без служебных символов');
    if (transport === 'telemost') return this.telemost();
    if (transport === 'boards') return this.boards(name);
    return this.document(name);
  }
  private headers() {
    return {
      Origin: 'https://telemost.yandex.ru',
      Referer: 'https://telemost.yandex.ru/',
      'Client-Instance-Id': randomUUID(),
      'Idempotency-Key': randomUUID(),
    };
  }
  private async telemost(): Promise<Resource> {
    const base = 'https://cloud-api.yandex.ru/telemost_front/v2/telemost',
      headers: Record<string, string> = this.headers();
    this.progress('checking_identity');
    const user = await this.session.json(base + '/users/me', undefined, { headers });
    this.verify(user);
    headers['X-Uid'] = this.user.uid;
    this.progress('creating_resource');
    const data = obj(
      await this.session.json(base + '/conferences?next_gen_media_platform_allowed=true', {}, { headers }),
    );
    const uri = str(data.uri),
      expiration = num(data.expiration_time);
    if (!uri || !meeting.test(uri))
      throw new YandexError('Встреча могла создаться. Проверьте Телемост перед повтором.');
    const resource: Resource = {
      url: uri,
      api_expiration_at:
        expiration !== undefined && expiration > 0 && expiration < 1e15 ? Math.floor(expiration / 1000) : null,
    };
    this.progress('checking_guest', resource);
    const guest = this.guestFactory();
    try {
      const check = obj(
        await guest.json(
          base +
            '/conferences/' +
            encodeURIComponent(uri) +
            '/connection?next_gen_media_platform_allowed=true&waiting_room_supported=true',
          undefined,
          { headers: this.headers() },
        ),
      );
      if (
        obj(check.conference_state).access_level !== 'PUBLIC' ||
        !str(obj(check.client_configuration).media_server_url)?.startsWith('wss://') ||
        !['room_id', 'peer_id', 'session_id', 'credentials'].every((k) => check[k]) ||
        check.room_id !== data.room_id
      )
        throw new YandexError('Не подтверждено свободное гостевое подключение к встрече');
      return resource;
    } finally {
      guest.clear();
    }
  }
  private async boards(name: string): Promise<Resource> {
    const base = 'https://boards.yandex.ru';
    let referer = base + '/cabinet/';
    const api = async (session: Session, action: string, content: Record<string, unknown>, ref = referer) => {
      const raw = await session.json(
        base + '/api',
        { action, content: Buffer.from(JSON.stringify(content)).toString('base64') },
        { headers: { Origin: base, Referer: ref, 'X-Requested-With': 'XMLHttpRequest' } },
      );
      const result = obj(raw);
      if (!raw || result.error || result.errors || result.status === 'error' || result.result === false)
        throw new YandexError('Яндекс Доски отклонили операцию');
      return result;
    };
    this.progress('checking_identity');
    await this.session.request(base + '/');
    const csrf = str((await api(this.session, 'init-csrf', {})).csrf);
    if (!csrf) throw new YandexError('Доски не выдали параметры входа');
    this.verify((await api(this.session, 'get-self-info', { csrf })).result);
    this.progress('creating_resource');
    const board = str((await api(this.session, 'make-whiteboard', { name, access_type: 10, csrf })).hash);
    if (!board || !/^[a-f0-9]{32}$/.test(board))
      throw new YandexError('Доска могла создаться. Проверьте кабинет перед повтором.');
    referer = base + '/whiteboard/?hash=' + board;
    const resource = { url: referer };
    this.progress('publishing_resource', resource);
    const context = { media: board, presentation: board, csrf },
      query = { hash: board, presentation: board, csrf };
    await api(this.session, 'update-dashboard-presentation', { ...context, access_type: 0 });
    await api(this.session, 'grant-permissions', { ...context, properties: { guest_mode: true } });
    const props = obj((await api(this.session, 'get-whiteboard-info', query)).presentation).properties;
    if (!isObject(props)) throw new YandexError('Нет свойств созданной доски');
    await api(this.session, 'update-dashboard-presentation', {
      ...context,
      properties: {
        ...props,
        guest_mode: true,
        guest_role: 1,
        guest_password: null,
        guest_password_expiration_date: null,
      },
    });
    const verify = (info: unknown) => {
      const presentation = obj(obj(info).presentation),
        properties = obj(presentation.properties),
        password = properties.guest_password;
      if (
        presentation.hash !== board ||
        presentation.access_type !== 0 ||
        properties.guest_mode !== true ||
        properties.guest_role !== 1 ||
        !(password === null || password === undefined || password === '')
      )
        throw new YandexError('Не подтверждено гостевое редактирование доски');
      return { properties, items: presentation.items };
    };
    verify(await api(this.session, 'get-whiteboard-info', query));
    this.progress('checking_guest', resource);
    const guest = this.guestFactory();
    try {
      await guest.request(referer);
      const guestRef = base + '/guest/?hash=' + board;
      await api(guest, 'request-guest-token', { hash: board, name: 'OpenFlux check' }, guestRef);
      const info = await api(guest, 'get-whiteboard-info', { hash: board }, guestRef),
        presentation = verify(info);
      const participant = obj(info.participant);
      if (
        info.has_authenticated_account ||
        participant.presentation !== board ||
        obj(participant.additional).guest !== true ||
        !Array.isArray(info.socket_servers) ||
        !list(info.socket_servers).some((server) => !!str(obj(server).ip))
      )
        throw new YandexError('Не подтверждено независимое гостевое подключение');
      if (!presentation.properties.current_slide) {
        const encoded = str(presentation.items);
        let items: unknown;
        try {
          if (encoded) items = parseOutside(Buffer.from(encoded, 'base64').toString());
        } catch {
          /* validated below */
        }
        if (!Array.isArray(items) || !str(obj(list(items)[0]).hash))
          throw new YandexError('На доске нет начальной страницы');
      }
      return resource;
    } finally {
      guest.clear();
    }
  }
  private async document(name: string): Promise<Resource> {
    this.progress('checking_identity');
    const config = await this.session.diskConfig();
    this.verify(obj(config).userCurrent);
    const sk = str(findValue(config, 'sk')),
      client = str(findValue(config, 'idClient')),
      external = str(findValue(config, 'skExternal'));
    if (!sk || !client || !external) throw new YandexError('Нет параметров создания документа');
    const disk = 'https://disk.yandex.ru';
    const filename = name.endsWith('.docx') ? name : name + '.docx';
    this.progress('creating_resource', { path: '/disk/' + filename });
    const editor = scriptJson(
      await this.session.request(
        disk +
          '/editnew/docx/disk?' +
          new URLSearchParams({ sk: external, filename: filename.slice(0, -5) }).toString(),
      ),
      'client-config',
    );
    const path = findValue(editor, 'resource_path');
    if (typeof path !== 'string' || !path.startsWith('/disk/'))
      throw new YandexError('Редактор не вернул путь документа');
    this.progress('publishing_resource', { path });
    const model = async (method: string, params: Record<string, unknown>) => {
      const raw = await this.session.json(
        disk + '/models-v2?' + new URLSearchParams({ m: method }).toString(),
        { sk, connection_id: client, apiMethod: method, requestParams: params },
        { headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-Retpath-Y': disk + '/client/disk', Origin: disk } },
      );
      const result = obj(raw);
      if (!raw || result.error || result.status === 'error') throw new YandexError('Яндекс Диск отклонил операцию');
      return result;
    };
    const published = await model('mpfs/set-public', { path, type: 'file', allowDefaultSettingsAvailable: true });
    const params = { path, meta: 'resource_id,short_url,office_access_state' },
      info = await model('mpfs/info', params),
      resourceId = findValue(info, 'resource_id'),
      short = findValue(info, 'short_url') ?? findValue(published, 'short_url');
    if (!resourceId || typeof short !== 'string' || !safeUrl(short))
      throw new YandexError('Диск не вернул ссылку документа');
    await model('mpfs/office-set-access-state', { resourceId, accessState: 'all' });
    if (findValue(await model('mpfs/info', params), 'office_access_state') !== 'all')
      throw new YandexError('Не подтверждено редактирование по ссылке');
    const page = scriptJson(await this.session.request(short), 'client-config'),
      docid = idText(findValue(obj(page).editorParams, 'idDoc'));
    const url = 'https://docs.yandex.ru/edit/d/' + (docid ?? '');
    if (!/^https:\/\/docs\.yandex\.ru\/edit\/d\/[A-Za-z0-9_-]{16,200}$/.test(url))
      throw new YandexError('Нет допустимой ссылки редактора');
    this.progress('resource_ready', { path, url });
    return { path, url };
  }
}
