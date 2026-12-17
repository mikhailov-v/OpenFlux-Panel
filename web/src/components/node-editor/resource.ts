import type { AccountProvider, JobInput, JobState } from '../../../../shared/models';
import type { ApiClient } from '../../api';
import { requestKey } from '../../utils/request-key';
import { providerTexts } from './node-form';

/** What the editor reads from a Yandex, Mail.ru or Cups.online resource job. */
interface ResourceResult {
  state: JobState;
  resource?: { url?: string };
  error?: string;
  retryable?: boolean;
}

/** A resource job ended without a link; its message is already meant for the user. */
export class ResourceFailure extends Error {}

const POLL_INTERVAL = 2000,
  POLL_LIMIT = 150;

/**
 * Creates the meeting, board, document or room a new node connects through, as an account job.
 *
 * Saving again after a failure repeats the same job (same idempotency key) instead of creating
 * a second resource, unless the request changed or the job failed before creating anything.
 */
export class ResourceCreator {
  private body = '';
  private key = '';
  private job = '';

  constructor(
    private api: ApiClient,
    /** False once the editor is closed: stop polling and drop the answer. */
    private open: () => boolean,
  ) {}

  /** Forget the previous job: the owner changed the account or the transport. */
  forget() {
    this.body = '';
    this.key = '';
    this.job = '';
  }

  /** The new resource's URL, or undefined if the editor was closed meanwhile. */
  async create(provider: AccountProvider, input: JobInput & { account_id: string }): Promise<string | undefined> {
    const body = JSON.stringify(input);
    if (body !== this.body) {
      this.body = body;
      this.key = requestKey();
      this.job = '';
    }
    if (!this.job) {
      const job = await this.api.post<{ id: string }>('/api/jobs', input, { key: this.key });
      if (!this.open()) return undefined;
      this.job = job.id;
    }
    let result: ResourceResult | undefined;
    for (let i = 0; i < POLL_LIMIT && this.open(); i++) {
      result = await this.api.get<ResourceResult>(
        '/api/accounts/' + input.account_id + '/' + provider + '/results/' + this.job,
      );
      if (!this.open()) return undefined;
      if (result.state !== 'queued' && result.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
    }
    if (!this.open()) return undefined;
    if (result?.state === 'succeeded' && result.resource?.url) return result.resource.url;
    // Nothing was created and a new attempt is safe: the next save starts a new job.
    const serviceRetry = provider === 'cups' || provider === 'mailru' ? result?.retryable : true;
    if (result?.state === 'failed' && !result.resource && serviceRetry) this.forget();
    throw new ResourceFailure(result?.error ?? providerTexts[provider].unconfirmed);
  }
}
