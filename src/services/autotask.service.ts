// Autotask Service Layer
// Wraps the autotask-node client with our specific types and error handling

import { AutotaskClient, ErrorLogger } from 'autotask-node';
import {
  AutotaskCompany,
  AutotaskContact,
  AutotaskTicket,
  AutotaskTimeEntry,
  AutotaskProject,
  AutotaskResource,
  AutotaskConfigurationItem,
  AutotaskContract,
  AutotaskInvoice,
  AutotaskTask,
  AutotaskQueryOptions,
  AutotaskTicketNote,
  AutotaskProjectNote,
  AutotaskCompanyNote,
  AutotaskTicketAttachment,
  AutotaskExpenseReport,
  AutotaskExpenseItem,
  AutotaskQuote,
  AutotaskBillingCode,
  AutotaskDepartment,
  AutotaskQueryOptionsExtended,
  AutotaskBillingItem,
  AutotaskBillingItemApprovalLevel
} from '../types/autotask';
import { McpServerConfig } from '../types/mcp';
import { Logger } from '../utils/logger';
import { FieldInfo, PicklistValue } from './picklist.cache';
import { buildPhoneCandidateSearch, isExactPhoneMatch, normalizePhoneToE164 } from '../utils/phone';
export { isExactPhoneMatch };

/**
 * True when an Autotask entity GET failed because the id is not a record, as
 * opposed to a transport, auth or 5xx failure.
 *
 * getCompany/getContact throw on a 404 rather than returning null, so an
 * existence check has to classify the error. The distinction matters: "this id
 * is not a record" is a usable answer, "Autotask is unreachable" is not, and
 * conflating them would have the consumer telling a caller their company does
 * not exist during an outage. Observed message from autotask-node for a
 * non-existent id is exactly "Resource not found".
 */
export function isNotFoundError(error: unknown): boolean {
  const e = error as any;
  const status = e?.response?.status ?? e?.originalError?.response?.status ?? e?.status;
  if (status === 404) return true;
  if (typeof status === 'number') return false; // a real HTTP status that is not 404
  return /resource not found/i.test(String(e?.message ?? ''));
}

/**
 * Decide the ticket-query window and page size. Pure; no I/O.
 *
 * Extracted from searchTickets so the MCP layer can report the SAME effective
 * page size the query actually used. Previously the response summary reported
 * `args.pageSize || 25`, which is the value the CALLER supplied — undefined for
 * every Ivy call — while the query itself ran at 500. Result: a company-scoped
 * search that returned the complete 90-day set still reported
 * `pageSize: 25, hasMore: true` (observed: returned 74, pageSize 25, hasMore
 * true), telling the consumer to paginate for records that do not exist.
 *
 * Window (2026-12-08, Brian): default to the last 30 days when the caller
 * filters by company/contact without a date range, and never reach back more
 * than 90 days (an older date is raised to 90 days). Was a 90-day default with
 * no ceiling; Ivy passed dates back to September and waited 8-10 s.
 * Original note: default window when the caller filters by company/contact
 * without any date range. Autotask /query has no server-side sort and returns
 * oldest-first by internal id — without this default the model has to paginate
 * through years of history to find recent tickets. searchTerm (ticket-number
 * lookup) is exempt; that path must find a single ticket regardless of age.
 * No-filter calls are exempt; there is no safe default without an identity
 * anchor.
 *
 * Page size: API max (500) whenever the 90d default applies, so high-volume
 * companies fit in one response (Sunseri's Bar LLC ~100 tickets/90d, typical
 * managed customer < 25). Caller can still override smaller.
 */
/**
 * Ticket statuses that mean "done" — verified against the live picklist
 * 2026-08-21 (18 active statuses): 5 = Complete, 20 = RMM Complete. Every
 * other status (Follow up, Waiting *, Ready Pickup, MC - *, ...) is a working
 * state and stays visible. Used only where excludeClosed is set; kept as an
 * exclusion list so unknown future statuses fail open.
 */
export const CLOSED_TICKET_STATUSES: readonly number[] = [5, 20];

export function resolveTicketQuery(
  options: AutotaskQueryOptionsExtended
): { lastActivityAfter?: string; createdAfter?: string; pageSize: number } {
  const hasIdentityFilter = options.companyId !== undefined || options.contactID !== undefined;
  const hasSearchTerm = !!options.searchTerm;
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const floorMs = now - TICKET_WINDOW_MAX_DAYS * DAY;
  const clamp = (v?: string): string | undefined =>
    v && new Date(v).getTime() < floorMs ? new Date(floorMs).toISOString() : v;

  let lastActivityAfter = options.lastActivityAfter;
  let createdAfter = options.createdAfter;
  if (hasIdentityFilter && !hasSearchTerm) {
    if (!lastActivityAfter && !createdAfter) {
      lastActivityAfter = new Date(now - TICKET_WINDOW_DEFAULT_DAYS * DAY).toISOString();
    }
    lastActivityAfter = clamp(lastActivityAfter);
    createdAfter = clamp(createdAfter);
  }

  // Full page whenever a window applies: Autotask returns oldest-first and the
  // service sorts newest-first afterwards, so a smaller page would drop the
  // newest tickets. The handler caps what reaches the model instead.
  const pageSize = Math.min(options.pageSize || (lastActivityAfter || createdAfter ? 500 : 25), 500);
  return { ...(lastActivityAfter && { lastActivityAfter }), ...(createdAfter && { createdAfter }), pageSize };
}

export const TICKET_WINDOW_DEFAULT_DAYS = 30;
export const TICKET_WINDOW_MAX_DAYS = 90;

// Quieter autotask-node logging (2026-12-08, Brian: logging was overboard).
// A successful request was a ~16-line context block on stderr plus two
// winston lines, so normal operation read as errors. It is now one line
// through our logger; warnings, retries and errors keep the library's full
// detail. The throughput warning (fires on nearly every request at phone-call
// traffic) is dropped.
const QUIET_FLAG = Symbol.for('cvit.quietAutotaskLogs');
export function quietAutotaskRequestLogs(appLogger: { info: (m: string) => void }): void {
  const proto = ErrorLogger.prototype as any;
  if (proto[QUIET_FLAG]) return;
  const original = proto.info;
  proto.info = function (message: string, context: any = {}, extra?: any) {
    if (message === 'Request completed successfully') {
      appLogger.info(`Autotask ${context?.operation ?? ''} ${extra?.statusCode ?? ''} ${context?.performance?.duration ?? '?'}ms`.replace(/\s+/g, ' ').trim());
      return;
    }
    return original.call(this, message, context, extra);
  };
  proto[QUIET_FLAG] = true;
}

const DROPPED_CLIENT_MESSAGES = new Set(['Making request', 'Request completed successfully', 'Low request throughput detected']);
export function muteClientChatter(clientLogger: any): void {
  if (!clientLogger || clientLogger[QUIET_FLAG]) return;
  for (const level of ['info', 'warn'] as const) {
    const original = clientLogger[level]?.bind(clientLogger);
    if (!original) continue;
    clientLogger[level] = (msg: any, ...rest: any[]) => {
      if (typeof msg === 'string' && DROPPED_CLIENT_MESSAGES.has(msg)) return clientLogger;
      return original(msg, ...rest);
    };
  }
  clientLogger[QUIET_FLAG] = true;
}

/** Autotask returns isActive as 1/0 or true/false depending on entity and path. */
function isActiveRecord(r: any): boolean {
  const v = r?.isActive;
  return v === undefined || v === null ? true : (v === true || v === 1 || v === '1' || v === 'true');
}

export class AutotaskService {
  private client: AutotaskClient | null = null;
  private logger: Logger;
  private config: McpServerConfig;
  private initializationPromise: Promise<void> | null = null;

  // Phone match cache (Fix C, 2026-12-09, Brian). A phone's contacts and
  // main-number companies depend only on the number and on Autotask data, not
  // on who is calling, so the call-start lookup and every contact lock on the
  // same call were running the same search (median 0.65s, up to 1.7s, on 26 of
  // 30 locks 12-08/12-09). Results are kept 5 minutes per number and dropped
  // whenever a contact or company is created or updated through this server.
  // A change made by hand in Autotask can take up to 5 minutes to show.
  private static readonly PHONE_MATCH_TTL_MS = 5 * 60_000;
  private phoneMatches = new Map<string, { at: number; value: any[] }>();
  private phoneMatchGen = 0;

  constructor(config: McpServerConfig, logger: Logger) {
    this.config = config;
    this.logger = logger;
    for (const m of ['createCompany', 'updateCompany', 'createContact', 'updateContact'] as const) {
      const original = (this as any)[m].bind(this);
      (this as any)[m] = async (...args: any[]) => {
        this.clearPhoneMatches();
        try { return await original(...args); } finally { this.clearPhoneMatches(); }
      };
    }
  }

  clearPhoneMatches(): void {
    this.phoneMatchGen++;
    this.phoneMatches.clear();
  }

  private async phoneMatch(kind: 'contacts' | 'companies', phone: string, fetch: () => Promise<any[]>): Promise<any[]> {
    const e164 = normalizePhoneToE164(phone).e164;
    if (!e164) return fetch();
    const key = `${kind}|${e164}`;
    const hit = this.phoneMatches.get(key);
    if (hit && Date.now() - hit.at < AutotaskService.PHONE_MATCH_TTL_MS) {
      return hit.value.map(x => ({ ...x }));
    }
    const gen = this.phoneMatchGen;
    const value = (await fetch()) || [];
    // A write that started meanwhile may have changed the answer: do not keep it.
    if (gen === this.phoneMatchGen) {
      if (this.phoneMatches.size >= 500) this.phoneMatches.clear();
      this.phoneMatches.set(key, { at: Date.now(), value });
    }
    return value.map(x => ({ ...x }));
  }

  /** Contacts carrying this phone. Cached; see phoneMatches. */
  searchContactsByPhone(phone: string): Promise<AutotaskContact[]> {
    return this.phoneMatch('contacts', phone, () => this.searchContacts({ phone }));
  }

  /** Companies whose main number is this phone. Cached; see phoneMatches. */
  searchCompaniesByPhone(phone: string): Promise<AutotaskCompany[]> {
    return this.phoneMatch('companies', phone, () => this.searchCompanies({ phone }));
  }

  /**
   * Initialize the Autotask client with credentials
   */
  async initialize(): Promise<void> {
    try {
      const { username, secret, integrationCode, apiUrl } = this.config.autotask;
      
      if (!username || !secret || !integrationCode) {
        throw new Error('Missing required Autotask credentials: username, secret, and integrationCode are required');
      }

      this.logger.info('Initializing Autotask client...');
      
      // Only include apiUrl if it's defined
      const authConfig: any = {
        username,
        secret,
        integrationCode,
        // In gateway mode, credentials are validated per-request by the actual
        // API calls. Skipping the /Version connection test avoids a 30s timeout
        // on every tool invocation when running stateless/per-request.
        skipConnectionTest: true,
      };

      if (apiUrl) {
        authConfig.apiUrl = apiUrl;
      }

      // Quieter autotask-node logging (2026-12-08, Brian: logging was
      // overboard). Each successful request was a ~16-line context block on
      // stderr, so normal operation read as errors. It is now one line
      // through our logger; warnings, retries and errors keep the library's
      // full detail. The throughput warning (fires on every request when
      // traffic is a phone call every few minutes) is dropped.
      // Each entity builds its own request handler with the library's shared
      // default ErrorLogger and the client's winston logger, so the patch
      // goes on those shared objects, not on one handler.
      quietAutotaskRequestLogs(this.logger);
      this.client = await AutotaskClient.create(authConfig);
      try {
        muteClientChatter((this.client as any).logger);
      } catch { /* logging tweak only; never block the client */ }

      this.logger.info('Autotask client initialized successfully');
    } catch (error) {
      this.logger.error('Failed to initialize Autotask client:', error);
      throw error;
    }
  }

  /**
   * Ensure client is initialized (with lazy initialization)
   */
  private async ensureClient(): Promise<AutotaskClient> {
    if (!this.client) {
      await this.ensureInitialized();
    }
    return this.client!;
  }

  /**
   * Ensure the client is initialized, handling concurrent calls
   */
  private async ensureInitialized(): Promise<void> {
    if (this.initializationPromise) {
      // Already initializing, wait for it to complete
      await this.initializationPromise;
      return;
    }

    if (this.client) {
      // Already initialized
      return;
    }

    // Start initialization
    this.initializationPromise = this.initialize();
    await this.initializationPromise;
  }

  // Company operations (using accounts in autotask-node)
  async getCompany(id: number): Promise<AutotaskCompany | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting company with ID: ${id}`);
      const result = await client.accounts.get(id);
      return result.data as AutotaskCompany || null;
    } catch (error) {
      this.logger.error(`Failed to get company ${id}:`, error);
      throw error;
    }
  }

  async searchCompanies(options: AutotaskQueryOptions = {}): Promise<AutotaskCompany[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching companies with options:', options);

      const filters: any[] = [];

      if (options.searchTerm) {
        filters.push({
          op: 'contains',
          field: 'companyName',
          value: options.searchTerm
        });
      }

      // Coarse phone lookup on company main phone (last 4 digits), exact re-match below.
      // Mirrors searchContacts phone handling; Companies have only `phone` (no mobile/alt).
      if (options.phone) {
        const candidateSearch = buildPhoneCandidateSearch(options.phone);

        this.logger.info('Company phone candidate search', {
          rawPhone: options.phone,
          last4: candidateSearch.last4
        });

        if (!candidateSearch.last4) {
          this.logger.info('Company phone candidate search could not derive last4', {
            rawPhone: options.phone
          });
          return [];
        }

        filters.push({
          op: 'contains',
          field: 'phone',
          value: candidateSearch.last4
        });
      }

      if (options.isActive !== undefined) {
        filters.push({
          op: 'eq',
          field: 'isActive',
          value: options.isActive
        });
      }

      const pageSize = Math.min(options.pageSize || 25, 200);
      const queryOptions: any = {
        pageSize,
        ...(options.page && { page: options.page }),
        ...(filters.length > 0 && { filter: filters }),
      };

      const result = await client.accounts.list(queryOptions as any);
      let companies = (result.data as AutotaskCompany[]) || [];

      if (options.phone && companies.length > 0) {
        companies = companies.filter((company) =>
          isExactPhoneMatch(options.phone!, company.phone)
        );

        this.logger.info('Company phone exact match filtering complete', {
          rawPhone: options.phone,
          remainingCompanies: companies.length
        });
      }

      this.logger.info(`Retrieved ${companies.length} companies (page ${options.page || 1}, pageSize ${pageSize})`);
      return companies;
    } catch (error) {
      this.logger.error('Failed to search companies:', error);
      throw error;
    }
  }

  async createCompany(company: Partial<AutotaskCompany>): Promise<number> {
    const client = await this.ensureClient();

    // Autotask requires companyName, companyType, phone, AND ownerResourceID on a
    // Company POST (verified via entityInformation/fields on this instance). The
    // model supplies name/phone/type; the server injects the account owner so the
    // model never picks a resourceID itself (same guardrail as the create_ticket
    // assignedResource* removal). Mirror createContact(): POST on the underlying
    // axios instance so Autotask's field-level validation errors surface instead
    // of collapsing into a generic "Server error (500)".
    try {
      const body: Record<string, any> = { ...company };
      if (body.ownerResourceID === undefined || body.ownerResourceID === null) {
        body.ownerResourceID = parseInt(process.env.AUTOTASK_DEFAULT_OWNER_RESOURCE_ID || '4', 10);
      }
      if (body.companyType === undefined || body.companyType === null) {
        body.companyType = 1; // Customer — CV default for Ivy-created intake companies
      }
      if (body.isActive === undefined || body.isActive === null) {
        body.isActive = true;
      }
      this.logger.debug('Creating company:', body);
      const axiosInstance = (client as any).axios;
      const response = await axiosInstance.post('Companies', body);
      const companyId = response.data?.itemId ?? response.data?.id;
      this.logger.info(`Company created with ID: ${companyId}`);
      return companyId;
    } catch (error) {
      this.logger.error('Failed to create company:', error);
      const apiErrors: string[] | undefined =
        (error as any)?.originalError?.response?.data?.errors ||
        (error as any)?.response?.data?.errors;
      if (apiErrors && apiErrors.length > 0) {
        throw new Error(`Autotask API error: ${apiErrors.join('; ')}`);
      }
      throw error;
    }
  }

  async updateCompany(id: number, updates: Partial<AutotaskCompany>): Promise<void> {
    const client = await this.ensureClient();

    // autotask-node's accounts.update() sends PUT /Companies/{id}, which Autotask
    // rejects with 405 (PUT would also null every field not in the body). Autotask's
    // partial-update verb is PATCH against the collection URL with the id IN THE BODY
    // (see REST_Updating_Data_PATCH). Bypass the SDK and PATCH directly — same pattern
    // as createContact — and surface real Autotask validation errors.
    try {
      this.logger.debug(`Updating company ${id}:`, updates);
      const axiosInstance = (client as any).axios;
      await axiosInstance.patch('Companies', { id, ...updates });
      this.logger.info(`Company ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update company ${id}:`, error);
      const apiErrors: string[] | undefined =
        (error as any)?.originalError?.response?.data?.errors ||
        (error as any)?.response?.data?.errors;
      if (apiErrors && apiErrors.length > 0) {
        throw new Error(`Autotask API error: ${apiErrors.join('; ')}`);
      }
      throw error;
    }
  }

  // Contact operations
  async getContact(id: number): Promise<AutotaskContact | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting contact with ID: ${id}`);
      const result = await client.contacts.get(id);
      const contact = (result.data as AutotaskContact) || null;
      // Inactive contacts are invisible to Ivy (2026-12-11): an inactive
      // record reads as not found, here and in searchContacts.
      if (contact && !isActiveRecord(contact)) {
        this.logger.info(`Contact ${id} is inactive; treated as not found`);
        return null;
      }
      return contact;
    } catch (error) {
      this.logger.error(`Failed to get contact ${id}:`, error);
      throw error;
    }
  }

  async searchContacts(options: AutotaskQueryOptions = {}): Promise<AutotaskContact[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching contacts with options:', options);

      const filters: any[] = [];

      if (options.searchTerm) {
        filters.push({
          op: 'or',
          items: [
            { op: 'contains', field: 'firstName', value: options.searchTerm },
            { op: 'contains', field: 'lastName', value: options.searchTerm },
            { op: 'contains', field: 'emailAddress', value: options.searchTerm }
          ]
        });
      }
      
      // Coarse phone lookup by last 4 digits, followed by exact local matching
      if (options.phone) {
        const candidateSearch = buildPhoneCandidateSearch(options.phone);
      
        this.logger.info('Phone candidate search', {
          rawPhone: options.phone,
          last4: candidateSearch.last4
        });
      
        if (!candidateSearch.last4) {
          this.logger.info('Phone candidate search could not derive last4', {
            rawPhone: options.phone
          });
          return [];
        }
      
        filters.push({
          op: 'or',
          items: [
            { field: 'phone', op: 'contains', value: candidateSearch.last4 },
            { field: 'mobilePhone', op: 'contains', value: candidateSearch.last4 },
            { field: 'alternatePhone', op: 'contains', value: candidateSearch.last4 }
          ]
        });
      }
      
      if (options.companyID !== undefined) {
        filters.push({
          op: 'eq',
          field: 'companyID',
          value: options.companyID
        });
      }

      // Active contacts only, always (2026-12-11). Ivy must never see or use
      // an inactive contact: on 12-11 a phone tiebreak picked an inactive
      // duplicate (T20261211.0015) and the ticket create was refused. Any
      // isActive the caller passes is ignored.
      filters.push({ op: 'eq', field: 'isActive', value: 1 });

      const pageSize = Math.min(options.pageSize || 25, 200);
      const queryOptions: any = {
        pageSize,
        ...(options.page && { page: options.page }),
        filter: filters,
      };

      const result = await client.contacts.list(queryOptions as any);
      let contacts = (result.data as AutotaskContact[]) || [];

      if (options.phone && contacts.length > 0) {
        contacts = contacts.filter((contact) =>
          isExactPhoneMatch(options.phone!, contact.phone) ||
          isExactPhoneMatch(options.phone!, contact.mobilePhone) ||
          isExactPhoneMatch(options.phone!, contact.alternatePhone)
        );
      
        this.logger.info('Phone exact match filtering complete', {
          rawPhone: options.phone,
          remainingContacts: contacts.length
        });
      }
      
      this.logger.info(`Retrieved ${contacts.length} contacts (page ${options.page || 1}, pageSize ${pageSize})`);
      return contacts;
    } catch (error) {
      this.logger.error('Failed to search contacts:', error);
      throw error;
    }
  }

  /**
   * Exact-email lookup, used to catch duplicate contacts before one is created.
   *
   * Autotask's `eq` on emailAddress is case-insensitive — verified against the
   * live API 2026-08-05, where 'kacctllc@gmail.com', 'Kacctllc@gmail.com' and
   * 'KACCTLLC@GMAIL.COM' each returned the same two rows.
   *
   * Fails OPEN: a duplicate check must never be the reason a create fails.
   */
  async findActiveContactsByEmail(email: string): Promise<AutotaskContact[]> {
    const value = (email || '').trim();
    if (!value) return [];
    try {
      const client = await this.ensureClient();
      const result = await client.contacts.list({
        pageSize: 25,
        filter: [
          { op: 'eq', field: 'emailAddress', value },
          { op: 'eq', field: 'isActive', value: 1 }
        ]
      } as any);
      const contacts = (result.data as AutotaskContact[]) || [];
      this.logger.info(`Duplicate-email lookup for ${value}: ${contacts.length} active match(es)`);
      return contacts;
    } catch (error) {
      this.logger.warn('Duplicate-email lookup failed; proceeding as if no match', { error });
      return [];
    }
  }

  /**
   * Does this company already hold at least one active contact?
   *
   * This is the line between "a brand-new account being opened on this call"
   * -- residential or business, both come in this way -- where the company and
   * its first contact are created seconds apart and there is nothing to expose,
   * and "an existing customer whose data a new contact would unlock".
   * Calibrated 2026-08-05 against the 32 contacts Ivy created in 30 days: it
   * separates the 16 new-account creates from the 16 into existing accounts
   * with no overlap.
   *
   * Throws rather than returning a default. The caller decides what an unknown
   * answer means, and for an access check that must be "refuse".
   */
  async companyHasContacts(companyID: number): Promise<boolean> {
    const client = await this.ensureClient();
    const result = await client.contacts.list({
      pageSize: 1,
      filter: [
        { op: 'eq', field: 'companyID', value: companyID },
        { op: 'eq', field: 'isActive', value: 1 }
      ]
    } as any);
    return (((result.data as AutotaskContact[]) || []).length > 0);
  }

  async createContact(contact: Partial<AutotaskContact>): Promise<number> {
    const client = await this.ensureClient();

    // Autotask REST API requires the parent-scoped sub-resource URL for
    // contact creation (e.g. /Companies/{companyID}/Contacts). The flat
    // /Contacts endpoint that autotask-node's contacts.create() targets
    // returns "Resource not found" for valid companies. Same root-cause
    // pattern as note creation — see createNote() below. Bypass the
    // entity wrapper and POST directly on the underlying axios instance.
    try {
      this.logger.debug('Creating contact:', contact);
      const companyID = (contact as any)?.companyID;
      if (companyID === undefined || companyID === null || typeof companyID !== 'number') {
        throw new Error('companyID is required (number) to create a contact');
      }
      // Autotask requires isActive on Contact POST. Default to active (1)
      // when caller didn't specify — matches the only sensible creation case.
      const body: Record<string, any> = { ...contact, companyID };
      if (body.isActive === undefined || body.isActive === null) {
        body.isActive = 1;
      }
      const axiosInstance = (client as any).axios;
      const response = await axiosInstance.post(`Companies/${companyID}/Contacts`, body);
      const contactId = response.data?.itemId ?? response.data?.id;
      this.logger.info(`Contact created with ID: ${contactId}`);
      return contactId;
    } catch (error) {
      this.logger.error('Failed to create contact:', error);
      const apiErrors: string[] | undefined =
        (error as any)?.originalError?.response?.data?.errors ||
        (error as any)?.response?.data?.errors;
      if (apiErrors && apiErrors.length > 0) {
        throw new Error(`Autotask API error: ${apiErrors.join('; ')}`);
      }
      throw error;
    }
  }

  async updateContact(id: number, updates: Partial<AutotaskContact>): Promise<void> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Updating contact ${id}:`, updates);
      await client.contacts.update(id, updates as any);
      this.logger.info(`Contact ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update contact ${id}:`, error);
      throw error;
    }
  }

  // Ticket operations
  async getTicket(id: number, fullDetails: boolean = false): Promise<AutotaskTicket | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting ticket with ID: ${id}, fullDetails: ${fullDetails}`);
      
      const result = await client.tickets.get(id);
      const ticket = result.data as AutotaskTicket;
      
      if (!ticket) {
        return null;
      }
      
      // Apply optimization unless full details requested
      return fullDetails ? ticket : this.optimizeTicketData(ticket);
    } catch (error) {
      this.logger.error(`Failed to get ticket ${id}:`, error);
      throw error;
    }
  }

  async searchTickets(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskTicket[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching tickets with options:', options);

      // Window + page size are decided by resolveTicketQuery (exported above) so
      // the MCP layer can report the SAME effective pageSize it actually used.
      const resolved = resolveTicketQuery(options);
      if (resolved.lastActivityAfter) options.lastActivityAfter = resolved.lastActivityAfter;
      if (resolved.createdAfter) options.createdAfter = resolved.createdAfter;

      const filters: any[] = [];

      if (options.searchTerm) {
        filters.push({
          op: 'beginsWith',
          field: 'ticketNumber',
          value: options.searchTerm
        });
      }

      if (options.contactID !== undefined) {
        filters.push({
          op: 'eq',
          field: 'contactID',
          value: options.contactID
        });
      }

      if (options.status !== undefined) {
        filters.push({
          op: 'eq',
          field: 'status',
          value: options.status
        });
      } else if (options.excludeClosed) {
        // Open-only default (patch 0008). Root-level filter items are AND-ed by
        // the Autotask REST API, so two noteq filters exclude both closed
        // states. Exclusion (not an open-id allowlist) so a status added to the
        // picklist later fails OPEN — it stays visible rather than silently
        // vanishing from Ivy's view.
        for (const closed of CLOSED_TICKET_STATUSES) {
          filters.push({ op: 'noteq', field: 'status', value: closed });
        }
      }

      if (options.unassigned === true) {
        filters.push({
          op: 'eq',
          field: 'assignedResourceID',
          value: null
        });
      } else if (options.assignedResourceID !== undefined) {
        filters.push({
          op: 'eq',
          field: 'assignedResourceID',
          value: options.assignedResourceID
        });
      }

      if (options.companyId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'companyID',
          value: options.companyId
        });
      }

      // Date filters
      if (options.createdAfter) {
        filters.push({
          op: 'gte',
          field: 'createDate',
          value: options.createdAfter
        });
      }
      if (options.createdBefore) {
        filters.push({
          op: 'lte',
          field: 'createDate',
          value: options.createdBefore
        });
      }
      if (options.lastActivityAfter) {
        filters.push({
          op: 'gte',
          field: 'lastActivityDate',
          value: options.lastActivityAfter
        });
      }

      const pageSize = resolved.pageSize;
      const queryOptions: any = {
        filter: filters,
        pageSize,
        ...(options.page && { page: options.page }),
        ...((options as any).sort && { sort: (options as any).sort }),
      };

      const result = await client.tickets.list(queryOptions);
      const tickets = (result.data as AutotaskTicket[]) || [];
      const optimizedTickets = tickets.map(ticket => this.optimizeTicketDataAggressive(ticket));

      // Newest-first sort. Autotask /query has no server-side sort and returns
      // records by internal id ascending. id is monotonically assigned by the
      // API and always populated, so id DESC is the most reliable proxy for
      // recency. lastActivityDate would be more semantically correct but
      // verified null on returned items in production (5/26).
      optimizedTickets.sort((a, b) => (b.id ?? 0) - (a.id ?? 0));

      this.logger.info(`Retrieved ${optimizedTickets.length} tickets (page ${options.page || 1}, pageSize ${pageSize})`);
      return optimizedTickets;
    } catch (error) {
      this.logger.error('Failed to search tickets:', error);
      throw error;
    }
  }

  /**
   * Aggressively optimize ticket data by keeping only essential fields
   * Since the API returns all 76 fields (~2KB per ticket), we need to be very selective
   */
  private optimizeTicketDataAggressive(ticket: AutotaskTicket): AutotaskTicket {
    // Keep only the most essential fields to minimize response size
    const optimized: AutotaskTicket = {};
    
    if (ticket.id !== undefined) optimized.id = ticket.id;
    if (ticket.ticketNumber !== undefined) optimized.ticketNumber = ticket.ticketNumber;
    if (ticket.title !== undefined) optimized.title = ticket.title;
    
    // Handle description with truncation
    if (ticket.description !== undefined && ticket.description !== null) {
      optimized.description = ticket.description.length > 200
        ? ticket.description.substring(0, 200) + '... [truncated - use get_ticket_details for full text]'
        : ticket.description;
    }
    
    if (ticket.status !== undefined) optimized.status = ticket.status;
    if (ticket.priority !== undefined) optimized.priority = ticket.priority;
    if (ticket.companyID !== undefined) optimized.companyID = ticket.companyID;
    if (ticket.contactID !== undefined) optimized.contactID = ticket.contactID;
    if (ticket.assignedResourceID !== undefined) optimized.assignedResourceID = ticket.assignedResourceID;
    // queueID is required by /phone-lookup to exclude machine-generated monitoring
    // tickets from the caller-facing continuity list. One integer per ticket.
    // Without it here the downstream filter silently passes everything.
    if (ticket.queueID !== undefined) optimized.queueID = ticket.queueID;
    if (ticket.createDate !== undefined) optimized.createDate = ticket.createDate;
    if (ticket.lastActivityDate !== undefined) optimized.lastActivityDate = ticket.lastActivityDate;
    if (ticket.dueDateTime !== undefined) optimized.dueDateTime = ticket.dueDateTime;
    if (ticket.completedDate !== undefined) optimized.completedDate = ticket.completedDate;
    if (ticket.estimatedHours !== undefined) optimized.estimatedHours = ticket.estimatedHours;
    if (ticket.ticketType !== undefined) optimized.ticketType = ticket.ticketType;
    if (ticket.source !== undefined) optimized.source = ticket.source;
    if (ticket.issueType !== undefined) optimized.issueType = ticket.issueType;
    if (ticket.subIssueType !== undefined) optimized.subIssueType = ticket.subIssueType;
    
    // Handle resolution with truncation
    if (ticket.resolution !== undefined && ticket.resolution !== null) {
      optimized.resolution = ticket.resolution.length > 100
        ? ticket.resolution.substring(0, 100) + '... [truncated - use get_ticket_details for full text]'
        : ticket.resolution;
    }
    
    return optimized;
  }

  /**
   * Optimize ticket data by truncating large text fields and removing unnecessary data
   * This is the less aggressive version used by getTicket
   */
  private optimizeTicketData(ticket: AutotaskTicket): AutotaskTicket {
    const maxDescriptionLength = 500;
    const maxNotesLength = 300;

    return {
      ...ticket,
      // Truncate description if too long
      description: ticket.description && ticket.description.length > maxDescriptionLength
        ? ticket.description.substring(0, maxDescriptionLength) + '... [truncated]'
        : ticket.description,
      
      // Remove or truncate potentially large fields
      resolution: ticket.resolution && ticket.resolution.length > maxNotesLength
        ? ticket.resolution.substring(0, maxNotesLength) + '... [truncated]'
        : ticket.resolution,
        
      // Remove arrays that might contain large amounts of data
      userDefinedFields: [],
      
      // Keep only essential custom fields, truncate if present
      ...(ticket.purchaseOrderNumber && { 
        purchaseOrderNumber: ticket.purchaseOrderNumber.length > 50 
          ? ticket.purchaseOrderNumber.substring(0, 50) + '...' 
          : ticket.purchaseOrderNumber 
      })
    };
  }

  async createTicket(ticket: Partial<AutotaskTicket>): Promise<number> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Creating ticket:', ticket);
      const result = await client.tickets.create(ticket as any);
      const ticketId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Ticket created with ID: ${ticketId}`);
      return ticketId;
    } catch (error) {
      this.logger.error('Failed to create ticket:', error);
      // Extract API-level validation errors from the original axios response so they
      // surface to the caller instead of being swallowed as a generic 500 message.
      const apiErrors: string[] | undefined =
        (error as any)?.originalError?.response?.data?.errors ||
        (error as any)?.response?.data?.errors;
      if (apiErrors && apiErrors.length > 0) {
        throw new Error(`Autotask API error: ${apiErrors.join('; ')}`);
      }
      throw error;
    }
  }

  async updateTicket(id: number, updates: Partial<AutotaskTicket>): Promise<void> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Updating ticket ${id}:`, updates);
      await (client as any).axios.patch('/Tickets', { id, ...updates });
      this.logger.info(`Ticket ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update ticket ${id}:`, error);
      throw error;
    }
  }

  // Time entry operations
  async createTimeEntry(timeEntry: Partial<AutotaskTimeEntry>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating time entry:', timeEntry);
      // autotask-node v2.1.0+ supports parent-child URL for ticket-scoped time entries
      if (timeEntry.ticketID) {
        const response = await (client as any).timeEntries.create(timeEntry.ticketID, timeEntry);
        const timeEntryId = response.data?.id;
        this.logger.info(`Time entry created with ID: ${timeEntryId}`);
        return timeEntryId;
      }
      // For task/project-scoped time entries, use direct axios call
      let endpoint: string;
      if (timeEntry.taskID) {
        endpoint = `/Tasks/${timeEntry.taskID}/TimeEntries`;
      } else if (timeEntry.projectID) {
        endpoint = `/Projects/${timeEntry.projectID}/TimeEntries`;
      } else {
        throw new Error('Time entry must have a ticketID, taskID, or projectID');
      }
      const response = await (client as any).axios.post(endpoint, timeEntry);
      const timeEntryId = response.data?.item?.id || response.data?.id;
      this.logger.info(`Time entry created with ID: ${timeEntryId}`);
      return timeEntryId;
    } catch (error) {
      this.logger.error('Failed to create time entry:', error);
      throw error;
    }
  }

  async getTimeEntries(options: AutotaskQueryOptions = {}): Promise<AutotaskTimeEntry[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Getting time entries with options:', options);
      const result = await client.timeEntries.list(options as any);
      return (result.data as AutotaskTimeEntry[]) || [];
    } catch (error) {
      this.logger.error('Failed to get time entries:', error);
      throw error;
    }
  }

  // Project operations
  async getProject(id: number): Promise<AutotaskProject | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting project with ID: ${id}`);
      const result = await client.projects.get(id);
      return result.data as unknown as AutotaskProject || null;
    } catch (error) {
      this.logger.error(`Failed to get project ${id}:`, error);
      throw error;
    }
  }

  async searchProjects(options: AutotaskQueryOptions = {}): Promise<AutotaskProject[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching projects with options:', options);
      
      // WORKAROUND: The autotask-node library's projects.list() method is broken
      // It uses GET with query params instead of POST with body like the working companies endpoint
      // We'll bypass it and make the correct API call directly
      
      // Prepare search body in the same format as working companies endpoint
      const searchBody: any = {};
      
      // Ensure there's a filter - Autotask API requires a filter
      if (!options.filter || (Array.isArray(options.filter) && options.filter.length === 0) || 
          (!Array.isArray(options.filter) && Object.keys(options.filter).length === 0)) {
        searchBody.filter = [
          {
            "op": "gte",
            "field": "id",
            "value": 0
          }
        ];
      } else {
        // If filter is provided as an object, convert to array format expected by API
        if (!Array.isArray(options.filter)) {
          const filterArray = [];
          for (const [field, value] of Object.entries(options.filter)) {
            filterArray.push({
              "op": "eq",
              "field": field,
              "value": value
            });
          }
          searchBody.filter = filterArray;
        } else {
          searchBody.filter = options.filter;
        }
      }

      // Add other search parameters
      if (options.sort) searchBody.sort = options.sort;
      if (options.page) searchBody.page = options.page;
      if (options.pageSize) searchBody.pageSize = options.pageSize;
      
      // Set default pagination and field limits
      const pageSize = options.pageSize || 25;
      const finalPageSize = pageSize > 100 ? 100 : pageSize;
      searchBody.pageSize = finalPageSize;

      this.logger.debug('Making direct API call to Projects/query with body:', searchBody);

      // Make the correct API call directly using the axios instance from the client
      const response = await (client as any).axios.post('/Projects/query', searchBody);
      
      // Extract projects from response (should be in response.data.items format)
      let projects: AutotaskProject[] = [];
      if (response.data && response.data.items) {
        projects = response.data.items;
      } else if (Array.isArray(response.data)) {
        projects = response.data;
      } else {
        this.logger.warn('Unexpected response format from Projects/query:', response.data);
        projects = [];
      }
      
      // Transform projects to optimize data size
      const optimizedProjects = projects.map(project => this.optimizeProjectData(project));
      
      this.logger.info(`Retrieved ${optimizedProjects.length} projects (optimized for size)`);
      return optimizedProjects;
    } catch (error: any) {
      // Check if it's the same 405 error pattern
      if (error.response && error.response.status === 405) {
        this.logger.warn('Projects endpoint may not support listing via API (405 Method Not Allowed). This is common with some Autotask configurations.');
        return [];
      }
      this.logger.error('Failed to search projects:', error);
      throw error;
    }
  }

  /**
   * Optimize project data by truncating large text fields
   */
  private optimizeProjectData(project: AutotaskProject): AutotaskProject {
    const maxDescriptionLength = 500;

    const optimizedDescription = project.description 
      ? (project.description.length > maxDescriptionLength
          ? project.description.substring(0, maxDescriptionLength) + '... [truncated]'
          : project.description)
      : '';

    return {
      ...project,
      description: optimizedDescription,
      // Remove potentially large arrays
      userDefinedFields: []
    };
  }

  async createProject(project: Partial<AutotaskProject>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating project:', project);
      const result = await client.projects.create(project as any);
      const projectId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Project created with ID: ${projectId}`);
      return projectId;
    } catch (error) {
      this.logger.error('Failed to create project:', error);
      throw error;
    }
  }

  async updateProject(id: number, updates: Partial<AutotaskProject>): Promise<void> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Updating project ${id}:`, updates);
      await client.projects.update(id, updates as any);
      this.logger.info(`Project ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update project ${id}:`, error);
      throw error;
    }
  }

  // Resource operations
  async getResource(id: number): Promise<AutotaskResource | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting resource with ID: ${id}`);
      const result = await client.resources.get(id);
      return result.data as AutotaskResource || null;
    } catch (error) {
      this.logger.error(`Failed to get resource ${id}:`, error);
      throw error;
    }
  }

  async searchResources(options: AutotaskQueryOptions = {}): Promise<AutotaskResource[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching resources with options:', options);

      const filters: any[] = [];

      if (options.searchTerm) {
        const term = String(options.searchTerm).trim();
        const orItems: any[] = [
          { op: 'contains', field: 'email', value: term },
          { op: 'contains', field: 'firstName', value: term },
          { op: 'contains', field: 'lastName', value: term }
        ];
        // Full-name blind spot (2026-08-20, conv_0601m0gh9rh7): "Jason Miller"
        // can never be contained in firstName OR lastName alone, so a full-name
        // search was structurally guaranteed zero results -- which read as
        // "no such person" and was spoken as one, about a real tech. Two or
        // more tokens adds first+last pairing as an OR branch.
        const toks = term.split(/\s+/);
        if (toks.length >= 2) {
          orItems.push({
            op: 'and',
            items: [
              { op: 'contains', field: 'firstName', value: toks[0] },
              { op: 'contains', field: 'lastName', value: toks[toks.length - 1] }
            ]
          });
        }
        filters.push({ op: 'or', items: orItems });
      }

      if ((options as any).isActive !== undefined) {
        filters.push({ op: 'eq', field: 'isActive', value: (options as any).isActive });
      }

      if ((options as any).resourceType !== undefined) {
        filters.push({ op: 'eq', field: 'resourceType', value: (options as any).resourceType });
      }

      const pageSize = Math.min(options.pageSize || 25, 500);
      const queryOptions: any = {
        pageSize,
        ...(options.page && { page: options.page }),
        ...(filters.length > 0 && { filter: filters }),
      };

      const result = await client.resources.list(queryOptions as any);
      const resources = (result.data as AutotaskResource[]) || [];

      this.logger.info(`Retrieved ${resources.length} resources (page ${options.page || 1}, pageSize ${pageSize})`);
      return resources;
    } catch (error) {
      this.logger.error('Failed to search resources:', error);
      throw error;
    }
  }

  // Configuration Item operations
  async getConfigurationItem(id: number): Promise<AutotaskConfigurationItem | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting configuration item with ID: ${id}`);
      const result = await client.configurationItems.get(id);
      return result.data as AutotaskConfigurationItem || null;
    } catch (error) {
      this.logger.error(`Failed to get configuration item ${id}:`, error);
      throw error;
    }
  }

  async searchConfigurationItems(options: AutotaskQueryOptions = {}): Promise<AutotaskConfigurationItem[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching configuration items with options:', options);
      const result = await client.configurationItems.list(options as any);
      return (result.data as AutotaskConfigurationItem[]) || [];
    } catch (error) {
      this.logger.error('Failed to search configuration items:', error);
      throw error;
    }
  }

  async createConfigurationItem(configItem: Partial<AutotaskConfigurationItem>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating configuration item:', configItem);
      const result = await client.configurationItems.create(configItem as any);
      const configItemId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Configuration item created with ID: ${configItemId}`);
      return configItemId;
    } catch (error) {
      this.logger.error('Failed to create configuration item:', error);
      throw error;
    }
  }

  async updateConfigurationItem(id: number, updates: Partial<AutotaskConfigurationItem>): Promise<void> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Updating configuration item ${id}:`, updates);
      await client.configurationItems.update(id, updates as any);
      this.logger.info(`Configuration item ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update configuration item ${id}:`, error);
      throw error;
    }
  }

  // Contract operations (read-only for now as they're complex)
  async getContract(id: number): Promise<AutotaskContract | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting contract with ID: ${id}`);
      const result = await client.contracts.get(id);
      return result.data as unknown as AutotaskContract || null;
    } catch (error) {
      this.logger.error(`Failed to get contract ${id}:`, error);
      throw error;
    }
  }

  async searchContracts(options: AutotaskQueryOptions = {}): Promise<AutotaskContract[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching contracts with options:', options);
      const result = await client.contracts.list(options as any);
      return (result.data as unknown as AutotaskContract[]) || [];
    } catch (error) {
      this.logger.error('Failed to search contracts:', error);
      throw error;
    }
  }

  // Invoice operations (read-only)
  async getInvoice(id: number): Promise<AutotaskInvoice | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting invoice with ID: ${id}`);
      const result = await client.invoices.get(id);
      return result.data as AutotaskInvoice || null;
    } catch (error) {
      this.logger.error(`Failed to get invoice ${id}:`, error);
      throw error;
    }
  }

  async searchInvoices(options: AutotaskQueryOptions = {}): Promise<AutotaskInvoice[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching invoices with options:', options);
      const result = await client.invoices.list(options as any);
      return (result.data as AutotaskInvoice[]) || [];
    } catch (error) {
      this.logger.error('Failed to search invoices:', error);
      throw error;
    }
  }

  // Task operations
  async getTask(id: number): Promise<AutotaskTask | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting task with ID: ${id}`);
      const result = await client.tasks.get(id);
      return result.data as unknown as AutotaskTask || null;
    } catch (error) {
      this.logger.error(`Failed to get task ${id}:`, error);
      throw error;
    }
  }

  async searchTasks(options: AutotaskQueryOptions = {}): Promise<AutotaskTask[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching tasks with options:', options);
      
      // Set default pagination
      const optimizedOptions = {
        ...options,
        pageSize: options.pageSize || 25,
        ...(options.pageSize && options.pageSize > 100 && { pageSize: 100 })
      };

      const result = await client.tasks.list(optimizedOptions as any);
      const tasks = (result.data as unknown as AutotaskTask[]) || [];
      
      // Transform tasks to optimize data size
      const optimizedTasks = tasks.map(task => this.optimizeTaskData(task));
      
      this.logger.info(`Retrieved ${optimizedTasks.length} tasks (optimized for size)`);
      return optimizedTasks;
    } catch (error) {
      this.logger.error('Failed to search tasks:', error);
      throw error;
    }
  }

  /**
   * Optimize task data by truncating large text fields
   */
  private optimizeTaskData(task: AutotaskTask): AutotaskTask {
    const maxDescriptionLength = 400;

    const optimizedDescription = task.description 
      ? (task.description.length > maxDescriptionLength
          ? task.description.substring(0, maxDescriptionLength) + '... [truncated]'
          : task.description)
      : '';

    return {
      ...task,
      description: optimizedDescription,
      // Remove potentially large arrays
      userDefinedFields: []
    };
  }

  async createTask(task: Partial<AutotaskTask>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating task:', task);
      const result = await client.tasks.create(task as any);
      const taskId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Task created with ID: ${taskId}`);
      return taskId;
    } catch (error) {
      this.logger.error('Failed to create task:', error);
      throw error;
    }
  }

  async updateTask(id: number, updates: Partial<AutotaskTask>): Promise<void> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Updating task ${id}:`, updates);
      await client.tasks.update(id, updates as any);
      this.logger.info(`Task ${id} updated successfully`);
    } catch (error) {
      this.logger.error(`Failed to update task ${id}:`, error);
      throw error;
    }
  }

  // Utility methods
  async testConnection(): Promise<boolean> {
    try {
      const client = await this.ensureClient();
      // Try to get account with ID 0 as a connection test
      const result = await client.accounts.get(0);
      this.logger.info('Connection test successful:', { hasData: !!result.data, resultType: typeof result });
      return true;
    } catch (error) {
      this.logger.error('Connection test failed:', error);
      return false;
    }
  }

  // =====================================================
  // NEW ENTITY METHODS - Phase 1: High-Priority Entities
  // =====================================================

  // Generic note operations
  private async getNote(parentField: string, parentId: number, noteId: number): Promise<any> {
    const client = await this.ensureClient();
    try {
      this.logger.debug(`Getting note - ${parentField}: ${parentId}, noteID: ${noteId}`);
      const result = await client.notes.list({
        filter: [
          { field: parentField, op: 'eq', value: parentId },
          { field: 'id', op: 'eq', value: noteId }
        ]
      });
      const notes = (result.data as any[]) || [];
      return notes[0] || null;
    } catch (error) {
      this.logger.error(`Failed to get note ${noteId} for ${parentField}=${parentId}:`, error);
      throw error;
    }
  }

  private async searchNotes(parentField: string, parentId: number, options: AutotaskQueryOptionsExtended = {}): Promise<any[]> {
    const client = await this.ensureClient();
    try {
      this.logger.debug(`Searching notes for ${parentField}=${parentId}:`, options);
      const result = await client.notes.list({
        filter: [{ field: parentField, op: 'eq', value: parentId }],
        pageSize: options.pageSize || 25
      });
      const notes = (result.data as any[]) || [];
      this.logger.info(`Retrieved ${notes.length} notes for ${parentField}=${parentId}`);
      return notes;
    } catch (error) {
      this.logger.error(`Failed to search notes for ${parentField}=${parentId}:`, error);
      throw error;
    }
  }

  private async createNote(parentField: string, parentId: number, note: Record<string, any>): Promise<number> {
    const client = await this.ensureClient();
    try {
      this.logger.debug(`Creating note for ${parentField}=${parentId}:`, note);
      // Autotask REST API requires sub-resource URLs (e.g. /Tickets/{id}/Notes) for note creation.
      // The flat /TicketNotes endpoint returns "Resource not found" for valid tickets.
      // Map parentField to the correct sub-resource path and body field name.
      const urlMap: Record<string, { path: string; bodyField: string }> = {
        ticketId:  { path: `Tickets/${parentId}/Notes`,   bodyField: 'ticketID' },
        projectId: { path: `Projects/${parentId}/Notes`,  bodyField: 'projectID' },
        accountId: { path: `Companies/${parentId}/Notes`, bodyField: 'companyID' },
      };
      const mapping = urlMap[parentField];
      if (!mapping) {
        throw new Error(`Unknown parent field for note creation: ${parentField}`);
      }
      const noteData: Record<string, any> = { ...note, [mapping.bodyField]: parentId };
      // Autotask requires the `publish` field on note POSTs; when missing the
      // upstream call fails as an opaque 500. Default to 1 (All Users) — the
      // overwhelmingly common case for caller-facing notes. Callers wanting
      // an internal-only note must pass publish=2 explicitly.
      if (noteData.publish === undefined || noteData.publish === null) {
        noteData.publish = 1;
      }
      const axiosInstance = (client as any).axios;
      const response = await axiosInstance.post(mapping.path, noteData);
      const noteId = response.data?.itemId ?? response.data?.id;
      this.logger.info(`Note created with ID: ${noteId} for ${parentField}=${parentId}`);
      return noteId;
    } catch (error) {
      this.logger.error(`Failed to create note for ${parentField}=${parentId}:`, error);
      // Surface Autotask validation errors clearly instead of letting them
      // bubble up as a generic 500 — mirrors createTicket's behavior.
      const apiErrors: string[] | undefined =
        (error as any)?.originalError?.response?.data?.errors ||
        (error as any)?.response?.data?.errors;
      if (apiErrors && apiErrors.length > 0) {
        throw new Error(`Autotask API error: ${apiErrors.join('; ')}`);
      }
      throw error;
    }
  }

  // Public note API (thin wrappers preserving existing signatures)
  async getTicketNote(ticketId: number, noteId: number): Promise<AutotaskTicketNote | null> {
    return this.getNote('ticketId', ticketId, noteId);
  }
  async searchTicketNotes(ticketId: number, opts?: AutotaskQueryOptionsExtended): Promise<AutotaskTicketNote[]> {
    return this.searchNotes('ticketId', ticketId, opts);
  }
  /** Tickets by id in one query (call-back rider). Max 25 ids. */
  async getTicketsByIds(ids: number[]): Promise<AutotaskTicket[]> {
    const clean = [...new Set(ids.map(Number).filter(n => n > 0))].slice(0, 25);
    if (clean.length === 0) return [];
    const client = await this.ensureClient();
    const result = await client.tickets.list({
      filter: [{ field: 'id', op: 'in', value: clean }],
      pageSize: clean.length,
    } as any);
    return ((result.data as any[]) || []) as AutotaskTicket[];
  }
  /** Ticket notes with an exact title created at or after sinceIso, on any ticket (call-back rider). */
  async searchRecentTicketNotesByTitle(title: string, sinceIso: string, pageSize = 25): Promise<AutotaskTicketNote[]> {
    const client = await this.ensureClient();
    const result = await (client as any).ticketNotes.list({
      filter: [
        { field: 'title', op: 'eq', value: title },
        { field: 'createDateTime', op: 'gte', value: sinceIso },
      ],
      pageSize,
    } as any);
    return ((result.data as any[]) || []) as AutotaskTicketNote[];
  }
  async createTicketNote(ticketId: number, note: Partial<AutotaskTicketNote>): Promise<number> {
    return this.createNote('ticketId', ticketId, note);
  }

  async getProjectNote(projectId: number, noteId: number): Promise<AutotaskProjectNote | null> {
    return this.getNote('projectId', projectId, noteId);
  }
  async searchProjectNotes(projectId: number, opts?: AutotaskQueryOptionsExtended): Promise<AutotaskProjectNote[]> {
    return this.searchNotes('projectId', projectId, opts);
  }
  async createProjectNote(projectId: number, note: Partial<AutotaskProjectNote>): Promise<number> {
    return this.createNote('projectId', projectId, note);
  }

  async getCompanyNote(companyId: number, noteId: number): Promise<AutotaskCompanyNote | null> {
    return this.getNote('accountId', companyId, noteId);
  }
  async searchCompanyNotes(companyId: number, opts?: AutotaskQueryOptionsExtended): Promise<AutotaskCompanyNote[]> {
    return this.searchNotes('accountId', companyId, opts);
  }
  async createCompanyNote(companyId: number, note: Partial<AutotaskCompanyNote>): Promise<number> {
    return this.createNote('accountId', companyId, note);
  }

  // Attachment entities - Using the generic attachments endpoint
  async getTicketAttachment(ticketId: number, attachmentId: number, includeData: boolean = false): Promise<AutotaskTicketAttachment | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting ticket attachment - TicketID: ${ticketId}, AttachmentID: ${attachmentId}, includeData: ${includeData}`);
      
      // Search for attachment by parent ID and attachment ID
      const result = await client.attachments.list({
        filter: [
          { field: 'parentId', op: 'eq', value: ticketId },
          { field: 'id', op: 'eq', value: attachmentId }
        ]
      });
      
      const attachments = (result.data as any[]) || [];
      return attachments.length > 0 ? attachments[0] as AutotaskTicketAttachment : null;
    } catch (error) {
      this.logger.error(`Failed to get ticket attachment ${attachmentId} for ticket ${ticketId}:`, error);
      throw error;
    }
  }

  async searchTicketAttachments(ticketId: number, options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskTicketAttachment[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Searching ticket attachments for ticket ${ticketId}:`, options);
      
      const optimizedOptions = {
        filter: [
          { field: 'parentId', op: 'eq', value: ticketId }
        ],
        pageSize: options.pageSize || 10
      };

      const result = await client.attachments.list(optimizedOptions);
      const attachments = (result.data as any[]) || [];
      
      this.logger.info(`Retrieved ${attachments.length} ticket attachments`);
      return attachments as AutotaskTicketAttachment[];
    } catch (error) {
      this.logger.error(`Failed to search ticket attachments for ticket ${ticketId}:`, error);
      throw error;
    }
  }

  // Expense entities
  async getExpenseReport(id: number): Promise<AutotaskExpenseReport | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting expense report with ID: ${id}`);
      const result = await client.expenseReports.get(id);
      return result.data as unknown as AutotaskExpenseReport || null;
    } catch (error) {
      this.logger.error(`Failed to get expense report ${id}:`, error);
      throw error;
    }
  }

  async searchExpenseReports(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskExpenseReport[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching expense reports with options:', options);
      
      // Build filter based on provided options
      const filters = [];
      if (options.submitterId) {
        filters.push({ field: 'resourceId', op: 'eq', value: options.submitterId });
      }
      if (options.status) {
        filters.push({ field: 'status', op: 'eq', value: options.status });
      }
      
      const queryOptions = {
        filter: filters.length > 0 ? filters : [{ field: 'id', op: 'gte', value: 0 }],
        pageSize: options.pageSize || 25
      };

      const result = await client.expenseReports.list(queryOptions);
      const reports = (result.data as any[]) || [];
      
      this.logger.info(`Retrieved ${reports.length} expense reports`);
      return reports as AutotaskExpenseReport[];
    } catch (error) {
      this.logger.error('Failed to search expense reports:', error);
      throw error;
    }
  }

  async createExpenseReport(report: Partial<AutotaskExpenseReport>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating expense report:', report);
      const result = await client.expenseReports.create(report as any);
      const reportId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Expense report created with ID: ${reportId}`);
      return reportId;
    } catch (error) {
      this.logger.error('Failed to create expense report:', error);
      throw error;
    }
  }

  async getExpenseItem(itemId: number): Promise<AutotaskExpenseItem | null> {
    const client = await this.ensureClient();

    try {
      this.logger.debug(`Getting expense item with ID: ${itemId}`);
      const result = await client.expenseItems.get(itemId);
      return result.data as unknown as AutotaskExpenseItem || null;
    } catch (error) {
      this.logger.error(`Failed to get expense item ${itemId}:`, error);
      throw error;
    }
  }

  async searchExpenseItems(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskExpenseItem[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching expense items with options:', options);

      const filters = [];
      if (options.expenseReportId) {
        filters.push({ field: 'expenseReportID', op: 'eq', value: options.expenseReportId });
      }
      if (options.startDate) {
        filters.push({ field: 'expenseDate', op: 'gte', value: options.startDate });
      }
      if (options.endDate) {
        filters.push({ field: 'expenseDate', op: 'lte', value: options.endDate });
      }

      const queryOptions = {
        filter: filters.length > 0 ? filters : [{ field: 'id', op: 'gte', value: 0 }],
        pageSize: options.pageSize || 25
      };

      const result = await client.expenseItems.list(queryOptions);
      const items = (result.data as any[]) || [];

      this.logger.info(`Retrieved ${items.length} expense items`);
      return items as AutotaskExpenseItem[];
    } catch (error) {
      this.logger.error('Failed to search expense items:', error);
      throw error;
    }
  }

  async createExpenseItem(item: Partial<AutotaskExpenseItem>): Promise<number> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Creating expense item:', item);
      const result = await client.expenseItems.create(item as any);
      const itemId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Expense item created with ID: ${itemId}`);
      return itemId;
    } catch (error) {
      this.logger.error('Failed to create expense item:', error);
      throw error;
    }
  }

  // Quote entity
  async getQuote(id: number): Promise<AutotaskQuote | null> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug(`Getting quote with ID: ${id}`);
      const result = await client.quotes.get(id);
      return result.data as AutotaskQuote || null;
    } catch (error) {
      this.logger.error(`Failed to get quote ${id}:`, error);
      throw error;
    }
  }

  async searchQuotes(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskQuote[]> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Searching quotes with options:', options);
      
      // Build filter based on provided options
      const filters = [];
      if (options.companyId) {
        filters.push({ field: 'accountId', op: 'eq', value: options.companyId });
      }
      if (options.contactId) {
        filters.push({ field: 'contactId', op: 'eq', value: options.contactId });
      }
      if (options.opportunityId) {
        filters.push({ field: 'opportunityId', op: 'eq', value: options.opportunityId });
      }
      if (options.searchTerm) {
        filters.push({ field: 'description', op: 'contains', value: options.searchTerm });
      }

      const queryOptions = {
        filter: filters.length > 0 ? filters : [{ field: 'id', op: 'gte', value: 0 }],
        pageSize: options.pageSize || 25
      };

      const result = await client.quotes.list(queryOptions);
      const quotes = (result.data as any[]) || [];
      
      this.logger.info(`Retrieved ${quotes.length} quotes`);
      return quotes as AutotaskQuote[];
    } catch (error) {
      this.logger.error('Failed to search quotes:', error);
      throw error;
    }
  }

  async createQuote(quote: Partial<AutotaskQuote>): Promise<number> {
    const client = await this.ensureClient();
    
    try {
      this.logger.debug('Creating quote:', quote);
      const result = await client.quotes.create(quote as any);
      const quoteId = (result.data as any)?.itemId ?? (result.data as any)?.id;
      this.logger.info(`Quote created with ID: ${quoteId}`);
      return quoteId;
    } catch (error) {
      this.logger.error('Failed to create quote:', error);
      throw error;
    }
  }

  // =====================================================
  // BILLING ITEMS - Approved and Posted billable items
  // =====================================================

  /**
   * Get a specific billing item by ID
   */
  async getBillingItem(id: number): Promise<AutotaskBillingItem | null> {
    const client = await this.ensureClient();

    try {
      this.logger.debug(`Getting billing item with ID: ${id}`);
      const result = await client.billingItems.get(id);
      return result.data as AutotaskBillingItem || null;
    } catch (error) {
      this.logger.error(`Failed to get billing item ${id}:`, error);
      throw error;
    }
  }

  /**
   * Search for billing items with optional filters
   * Billing items represent approved and posted billable items
   */
  async searchBillingItems(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskBillingItem[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching billing items with options:', options);

      const filters: any[] = [];

      // Filter by company
      if (options.companyId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'companyID',
          value: options.companyId
        });
      }

      // Filter by ticket
      if ((options as any).ticketId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'ticketID',
          value: (options as any).ticketId
        });
      }

      // Filter by project
      if ((options as any).projectId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'projectID',
          value: (options as any).projectId
        });
      }

      // Filter by contract
      if ((options as any).contractId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'contractID',
          value: (options as any).contractId
        });
      }

      // Filter by invoice
      if ((options as any).invoiceId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'invoiceID',
          value: (options as any).invoiceId
        });
      }

      // Date range filters for postedDate
      if ((options as any).postedAfter) {
        filters.push({
          op: 'gte',
          field: 'postedDate',
          value: (options as any).postedAfter
        });
      }
      if ((options as any).postedBefore) {
        filters.push({
          op: 'lte',
          field: 'postedDate',
          value: (options as any).postedBefore
        });
      }

      // If no filters provided, use a default to satisfy API requirement
      if (filters.length === 0) {
        filters.push({
          op: 'gte',
          field: 'id',
          value: 0
        });
      }

      const pageSize = Math.min(options.pageSize || 25, 500);
      const queryOptions: any = {
        filter: filters,
        pageSize,
        ...(options.page && { page: options.page }),
        ...((options as any).sort && { sort: (options as any).sort }),
      };

      const result = await client.billingItems.list(queryOptions);
      const billingItems = (result.data as AutotaskBillingItem[]) || [];

      this.logger.info(`Retrieved ${billingItems.length} billing items (page ${options.page || 1}, pageSize ${pageSize})`);
      return billingItems;
    } catch (error) {
      this.logger.error('Failed to search billing items:', error);
      throw error;
    }
  }

  // =====================================================
  // BILLING ITEM APPROVAL LEVELS - Multi-level approval records
  // =====================================================

  /**
   * Search for billing item approval levels
   * These describe multi-level approval records for Autotask time entries
   */
  async searchBillingItemApprovalLevels(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskBillingItemApprovalLevel[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching billing item approval levels with options:', options);

      const filters: any[] = [];

      // Filter by time entry
      if ((options as any).timeEntryId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'timeEntryID',
          value: (options as any).timeEntryId
        });
      }

      // Filter by approval resource (approver)
      if ((options as any).approvalResourceId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'approvalResourceID',
          value: (options as any).approvalResourceId
        });
      }

      // Filter by approval level
      if ((options as any).approvalLevel !== undefined) {
        filters.push({
          op: 'eq',
          field: 'approvalLevel',
          value: (options as any).approvalLevel
        });
      }

      // Date range filters
      if ((options as any).approvedAfter) {
        filters.push({
          op: 'gte',
          field: 'approvalDateTime',
          value: (options as any).approvedAfter
        });
      }
      if ((options as any).approvedBefore) {
        filters.push({
          op: 'lte',
          field: 'approvalDateTime',
          value: (options as any).approvedBefore
        });
      }

      // If no filters provided, use a default
      if (filters.length === 0) {
        filters.push({
          op: 'gte',
          field: 'id',
          value: 0
        });
      }

      const pageSize = Math.min(options.pageSize || 25, 500);
      const queryOptions: any = {
        filter: filters,
        pageSize,
        ...(options.page && { page: options.page }),
        ...((options as any).sort && { sort: (options as any).sort }),
      };

      const result = await client.billingItemApprovalLevels.list(queryOptions);
      const approvalLevels = (result.data as AutotaskBillingItemApprovalLevel[]) || [];

      this.logger.info(`Retrieved ${approvalLevels.length} billing item approval levels (page ${options.page || 1}, pageSize ${pageSize})`);
      return approvalLevels;
    } catch (error) {
      this.logger.error('Failed to search billing item approval levels:', error);
      throw error;
    }
  }

  /**
   * Search for time entries with optional filters
   * Exposes the existing getTimeEntries method with more filter options
   */
  async searchTimeEntries(options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskTimeEntry[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug('Searching time entries with options:', options);

      const filters: any[] = [];

      // Filter by resource
      if ((options as any).resourceId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'resourceID',
          value: (options as any).resourceId
        });
      }

      // Filter by ticket
      if ((options as any).ticketId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'ticketID',
          value: (options as any).ticketId
        });
      }

      // Filter by project
      if ((options as any).projectId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'projectID',
          value: (options as any).projectId
        });
      }

      // Filter by task
      if ((options as any).taskId !== undefined) {
        filters.push({
          op: 'eq',
          field: 'taskID',
          value: (options as any).taskId
        });
      }

      // Date range filters
      if ((options as any).dateWorkedAfter) {
        filters.push({
          op: 'gte',
          field: 'dateWorked',
          value: (options as any).dateWorkedAfter
        });
      }
      if ((options as any).dateWorkedBefore) {
        filters.push({
          op: 'lte',
          field: 'dateWorked',
          value: (options as any).dateWorkedBefore
        });
      }

      // Approval status filter - key for finding un-posted entries
      const approvalStatus = (options as any).approvalStatus;
      if (approvalStatus === 'unapproved') {
        // billingApprovalDateTime is null means not yet approved/posted
        filters.push({
          op: 'eq',
          field: 'billingApprovalDateTime',
          value: null
        });
      } else if (approvalStatus === 'approved') {
        // billingApprovalDateTime is not null means already approved/posted
        filters.push({
          op: 'isnotnull',
          field: 'billingApprovalDateTime'
        });
      }
      // 'all' or undefined = no filter

      // Billable status filter
      if ((options as any).billable !== undefined) {
        filters.push({
          op: 'eq',
          field: 'isNonBillable',
          value: !(options as any).billable  // isNonBillable is inverse of billable
        });
      }

      // If no filters provided, use a default
      if (filters.length === 0) {
        filters.push({
          op: 'gte',
          field: 'id',
          value: 0
        });
      }

      const pageSize = Math.min(options.pageSize || 25, 500);
      const queryOptions: any = {
        filter: filters,
        pageSize,
        ...(options.page && { page: options.page }),
        ...((options as any).sort && { sort: (options as any).sort }),
      };

      const result = await client.timeEntries.list(queryOptions);
      const timeEntries = (result.data as AutotaskTimeEntry[]) || [];

      this.logger.info(`Retrieved ${timeEntries.length} time entries (page ${options.page || 1}, pageSize ${pageSize})`);
      return timeEntries;
    } catch (error) {
      this.logger.error('Failed to search time entries:', error);
      throw error;
    }
  }

  // BillingCode and Department entities are not directly available in autotask-node
  // These would need to be implemented via custom API calls or alternative endpoints
  async getBillingCode(_id: number): Promise<AutotaskBillingCode | null> {
    throw new Error('Billing codes API not directly available in autotask-node library');
  }

  async searchBillingCodes(_options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskBillingCode[]> {
    throw new Error('Billing codes API not directly available in autotask-node library');
  }

  async getDepartment(_id: number): Promise<AutotaskDepartment | null> {
    throw new Error('Departments API not directly available in autotask-node library');
  }

  async searchDepartments(_options: AutotaskQueryOptionsExtended = {}): Promise<AutotaskDepartment[]> {
    throw new Error('Departments API not directly available in autotask-node library');
  }

  /**
   * Get field information for an entity type (including picklist values)
   * Calls the Autotask REST API: GET /v1.0/{entityType}/entityInformation/fields
   */
  async getFieldInfo(entityType: string): Promise<FieldInfo[]> {
    const client = await this.ensureClient();

    try {
      this.logger.debug(`Getting field info for entity: ${entityType}`);

      // Access the internal axios instance to call the field info endpoint
      const axios = (client as any).axios;
      if (!axios) {
        throw new Error('Unable to access HTTP client from AutotaskClient');
      }

      const response = await axios.get(`/${entityType}/entityInformation/fields`);
      const data = response.data;

      // The Autotask API returns { fields: [...] }
      const rawFields = data?.fields || data?.items || data || [];

      return rawFields.map((field: any) => ({
        name: field.name,
        dataType: field.dataType,
        length: field.length,
        isRequired: field.isRequired || false,
        isReadOnly: field.isReadOnly || false,
        isQueryable: field.isQueryable || false,
        isReference: field.isReference || false,
        referenceEntityType: field.referenceEntityType,
        isPickList: field.isPickList || false,
        picklistValues: field.picklistValues?.map((pv: any) => ({
          value: String(pv.value),
          label: pv.label || pv.name || String(pv.value),
          isDefaultValue: pv.isDefaultValue || false,
          sortOrder: pv.sortOrder,
          isActive: pv.isActive !== false,
          isSystem: pv.isSystem || false,
          parentValue: pv.parentValue ? String(pv.parentValue) : undefined,
        })) as PicklistValue[] | undefined,
        picklistParentValueField: field.picklistParentValueField,
      }));
    } catch (error) {
      this.logger.error(`Failed to get field info for ${entityType}:`, error);
      throw error;
    }
  }

  // -------- Company Categories --------
  // CompanyCategories is a small, mostly-static reference entity. We list all
  // active rows once and cache them in memory for the life of the process.
  // Used by /phone-lookup to surface the routable customer category (e.g.
  // "Commercial", "Residential") alongside classification.

  private companyCategoryCache: Map<number, { id: number; name: string; isActive: boolean }> | null = null;

  // Try multiple endpoints/methods to enumerate CompanyCategories. Some Autotask
  // tenants block /query on this entity (it is GET-only per the docs). Strategy:
  //   1) POST /CompanyCategories/query                  (works on many tenants)
  //   2) GET  /CompanyCategories?search={...}           (alternate query form)
  //   3) GET  /CompanyCategories/entityInformation/fields could not help; falls back to per-id GET
  // Whichever succeeds populates the cache. Returns the populated cache (possibly empty on full failure).
  private async loadCompanyCategories(): Promise<Map<number, { id: number; name: string; isActive: boolean }>> {
    const client = await this.ensureClient();
    const axios = (client as any).axios;
    if (!axios) {
      throw new Error('Unable to access HTTP client from AutotaskClient');
    }
    const map = new Map<number, { id: number; name: string; isActive: boolean }>();
    const ingest = (rows: any[]) => {
      for (const r of rows) {
        if (r && r.id != null) {
          map.set(Number(r.id), {
            id: Number(r.id),
            name: String(r.name ?? r.nickname ?? `Category ${r.id}`),
            isActive: r.isActive !== false,
          });
        }
      }
    };

    const attempts: Array<{ label: string; fn: () => Promise<any> }> = [
      {
        label: 'POST /CompanyCategories/query',
        fn: () => axios.post('/CompanyCategories/query', {
          filter: [{ op: 'gte', field: 'id', value: 0 }],
          maxRecords: 500,
        }),
      },
      {
        label: 'GET /CompanyCategories/query?search={...}',
        fn: () => axios.get('/CompanyCategories/query', {
          params: { search: JSON.stringify({ filter: [{ op: 'gte', field: 'id', value: 0 }] }) },
        }),
      },
    ];

    const errors: string[] = [];
    for (const attempt of attempts) {
      try {
        const response = await attempt.fn();
        const data = response?.data;
        const rows = data?.items || data?.Items || (Array.isArray(data) ? data : []) || [];
        if (Array.isArray(rows) && rows.length > 0) {
          ingest(rows);
          this.logger.debug(`CompanyCategories loaded via ${attempt.label}`, { count: rows.length });
          this.companyCategoryCache = map;
          return map;
        }
        errors.push(`${attempt.label}: returned ${rows.length} rows`);
      } catch (e: any) {
        const status = e?.response?.status;
        const body = e?.response?.data;
        const bodyStr = typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body)?.slice(0, 200);
        errors.push(`${attempt.label}: status=${status} ${bodyStr}`);
      }
    }

    // All bulk strategies failed. Throw with all collected error info.
    throw new Error(`CompanyCategories enumeration failed across ${attempts.length} strategies: ${errors.join(' | ')}`);
  }

  /**
   * List CompanyCategory rows (id, name, isActive). Cached after first load.
   */
  async listCompanyCategories(opts: { activeOnly?: boolean } = {}): Promise<Array<{ id: number; name: string; isActive: boolean }>> {
    try {
      const map = this.companyCategoryCache ?? await this.loadCompanyCategories();
      const all = Array.from(map.values());
      return opts.activeOnly ? all.filter(c => c.isActive) : all;
    } catch (error) {
      // Bulk enumeration can fail when the API user lacks CompanyCategories
      // query permission. Fall back to the hardcoded tenant map rather than
      // erroring the tool call.
      this.logger.warn('CompanyCategories enumeration failed; serving hardcoded fallback', { err: (error as Error)?.message });
      return Object.entries(AutotaskService.HARDCODED_CATEGORY_NAMES).map(([id, name]) => ({ id: Number(id), name, isActive: true }));
    }
  }

  /**
   * Tenant-specific hardcoded category names for the IDs we care about for
   * routing. Used as a fast path AND as a fallback when the API user lacks
   * query permission on CompanyCategories. Add new IDs here as they appear.
   */
  // Full tenant list, verified against Autotask 2026-12-08 (StackJack
  // at_list_company_categories): Residential is id 100, not 3, so every
  // residential company missed this fast path and paid a live lookup.
  private static readonly HARDCODED_CATEGORY_NAMES: Record<number, string> = {
    1: 'Commercial',
    2: 'Standard (non-editable)',
    100: 'Residential',
  };

  /**
   * Resolve a single category by id. Hardcoded fast path for known IDs,
   * then cache, then bulk-load, then per-id GET fallback.
   */
  private companyCategoryBulkFailed = false;

  /** Startup warm-up: try the bulk category load once; remember a failure. */
  async warmCompanyCategories(): Promise<void> {
    if (this.companyCategoryBulkFailed) return;
    try { await this.loadCompanyCategories(); }
    catch (err) {
      this.companyCategoryBulkFailed = true;
      this.logger.info('Bulk CompanyCategories unavailable; categories load per id on first use', { err: (err as Error)?.message });
    }
  }

  async getCompanyCategory(id: number | null | undefined): Promise<{ id: number; name: string; isActive: boolean } | null> {
    if (id === null || id === undefined) return null;
    const numId = Number(id);

    // Hardcoded fast path. Bypasses Autotask permission requirements.
    const hardcodedName = AutotaskService.HARDCODED_CATEGORY_NAMES[numId];
    if (hardcodedName) {
      return { id: numId, name: hardcodedName, isActive: true };
    }

    // Fast path: cache hit.
    if (this.companyCategoryCache && this.companyCategoryCache.has(numId)) {
      return this.companyCategoryCache.get(numId) ?? null;
    }

    // Try bulk load once per process; if it works the cache is populated. A
    // failed bulk load is not retried per lookup (2026-12-08): each failed
    // round of strategies cost ~3 s on every uncached id at call start.
    if (!this.companyCategoryBulkFailed) {
      try {
        const map = await this.loadCompanyCategories();
        if (map.has(numId)) return map.get(numId) ?? null;
      } catch (bulkErr) {
        this.companyCategoryBulkFailed = true;
        this.logger.warn('Bulk CompanyCategories load failed, using per-id GET from now on', { err: (bulkErr as Error)?.message });
      }
    }

    // Per-id GET fallback: works when bulk endpoints are blocked.
    try {
      const client = await this.ensureClient();
      const axios = (client as any).axios;
      const response = await axios.get(`/CompanyCategories/${numId}`);
      const item = response?.data?.item || response?.data;
      if (item && item.id != null) {
        const row = {
          id: Number(item.id),
          name: String(item.name ?? item.nickname ?? `Category ${item.id}`),
          isActive: item.isActive !== false,
        };
        // Initialize cache if needed and populate this single row.
        if (!this.companyCategoryCache) this.companyCategoryCache = new Map();
        this.companyCategoryCache.set(numId, row);
        return row;
      }
      return null;
    } catch (error) {
      this.logger.warn('Per-id CompanyCategory GET failed', { id: numId, err: (error as Error)?.message });
      return null;
    }
  }

  /**
   * Get current business status from Autotask InternalLocationWithBusinessHours and Holidays.
   * Returns business_status: 'open' | 'closed_holiday' | 'closed_weekend' | 'closed_after_hours',
   * holiday_name (non-empty only when closed_holiday), and next_open_text — a plain-English
   * string (e.g. "tomorrow at 8 AM Pacific") when closed; empty when open.
   * All time comparisons use America/Los_Angeles (Pacific, DST-aware).
   */
  // Business-hours snapshot (2026-12-08, Brian: load it once a day, never
  // make a call wait). The internal location's hours and the holidays from
  // yesterday through the next 15 days are loaded at startup and refreshed in
  // the background after the Pacific date changes. Calls only read memory;
  // open or closed is still decided from the clock on every call. A failed
  // refresh keeps the previous snapshot. Only a cold start before the first
  // load finishes waits on Autotask.
  private bizSnapshot: { dateKey: string; loc: any; holidays: Map<string, string> } | null = null;
  private bizLoading: Promise<void> | null = null;
  private bizRefreshTimer: NodeJS.Timeout | null = null;

  private static ptDateKey(d: Date = new Date()): string {
    // en-CA formats as YYYY-MM-DD
    return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  }

  private loadBusinessSnapshot(): Promise<void> {
    if (this.bizLoading) return this.bizLoading;
    this.bizLoading = (async () => {
      const client = await this.ensureClient();
      const locResult = await client.internalLocationWithBusinessHours.list({});
      const locations = (locResult.data as any[]) || [];
      if (locations.length === 0) {
        throw new Error('No internal location configured in Autotask');
      }
      const loc = locations.find((l: any) => l.isDefault) || locations[0];
      const holidays = new Map<string, string>();
      const holidaySetID = loc.holidaySetID ?? null;
      if (holidaySetID) {
        const DAY = 24 * 60 * 60 * 1000;
        const from = AutotaskService.ptDateKey(new Date(Date.now() - DAY));
        const to   = AutotaskService.ptDateKey(new Date(Date.now() + 15 * DAY));
        // Array-form filter REQUIRED: autotask-node's object->array conversion keeps
        // only the FIRST operator per field (Object.entries(value)[0]), silently
        // dropping the lte bound -> every future holiday matched "today" (F37 bug,
        // found 2026-07-18). Arrays pass through to the API untouched.
        const holResult = await client.holidays.list({
          filter: [
            { op: 'eq',  field: 'holidaySetID', value: holidaySetID },
            { op: 'gte', field: 'holidayDate',  value: `${from}T00:00:00Z` },
            { op: 'lte', field: 'holidayDate',  value: `${to}T23:59:59Z` },
          ] as any
        });
        for (const h of (holResult.data as any[]) || []) {
          if (h.holidayDate) holidays.set(String(h.holidayDate).substring(0, 10), h.holidayName || '');
        }
      }
      this.bizSnapshot = { dateKey: AutotaskService.ptDateKey(), loc, holidays };
      this.logger.info('Business hours snapshot loaded', { dateKey: this.bizSnapshot.dateKey, holidays: holidays.size });
    })().finally(() => { this.bizLoading = null; });
    return this.bizLoading;
  }

  /** Load now and refresh in the background whenever the Pacific date changes. */
  startBusinessHoursRefresh(): void {
    if (this.bizRefreshTimer) return;
    const refresh = () => {
      if (this.bizSnapshot && this.bizSnapshot.dateKey === AutotaskService.ptDateKey()) return;
      this.loadBusinessSnapshot().catch((err) =>
        this.logger.warn('Business hours snapshot refresh failed; keeping the previous one', { error: String(err) }));
    };
    refresh();
    this.bizRefreshTimer = setInterval(refresh, 5 * 60 * 1000);
    this.bizRefreshTimer.unref?.();
  }

  stopBusinessHoursRefresh(): void {
    if (this.bizRefreshTimer) clearInterval(this.bizRefreshTimer);
    this.bizRefreshTimer = null;
  }

  private async getBusinessSnapshot(): Promise<{ loc: any; holidays: Map<string, string> }> {
    if (!this.bizSnapshot) await this.loadBusinessSnapshot();
    return this.bizSnapshot!;
  }

  async getBusinessStatus(): Promise<{ business_status: string; holiday_name: string; next_open_text: string }> {
    const snap = await this.getBusinessSnapshot();

    // Current time in Pacific Time (DST-aware)
    const nowPT   = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const year    = nowPT.getFullYear();
    const month   = nowPT.getMonth() + 1;
    const day     = nowPT.getDate();
    const hour    = nowPT.getHours();
    const minute  = nowPT.getMinutes();
    const dow     = nowPT.getDay(); // 0=Sun

    const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const todayKey = dayNames[dow];

    // 1. Primary internal location with business hours (daily snapshot).
    const loc               = snap.loc;
    const holidaySetID      = loc.holidaySetID      ?? null;
    const noHoursOnHolidays = loc.noHoursOnHolidays ?? true;

    let businessStatus = 'open';
    let holidayName    = '';

    // 2. Holiday check (daily snapshot).
    if (holidaySetID && noHoursOnHolidays) {
      const pad = (n: number) => String(n).padStart(2, '0');
      const todayKey10 = `${year}-${pad(month)}-${pad(day)}`;
      if (snap.holidays.has(todayKey10)) {
        businessStatus = 'closed_holiday';
        holidayName    = snap.holidays.get(todayKey10) || '';
      }
    }

    // 3. Weekend check
    if (businessStatus === 'open' && (dow === 0 || dow === 6)) {
      businessStatus = 'closed_weekend';
    }

    // 4. Business hours check (weekday only)
    if (businessStatus === 'open') {
      const startRaw: string = loc[`${todayKey}BusinessHoursStartTime`] || '';
      const endRaw:   string = loc[`${todayKey}BusinessHoursEndTime`]   || '';

      // Times stored as datetime strings: "2000-01-01T08:00:00.000Z"
      // Extract HH:MM treating as local (Autotask stores in tenant TZ)
      const parseTime = (raw: string): { h: number; m: number } | null => {
        const m = raw.match(/T(\d{2}):(\d{2})/);
        return m ? { h: parseInt(m[1], 10), m: parseInt(m[2], 10) } : null;
      };

      const start = parseTime(startRaw);
      const end   = parseTime(endRaw);

      if (!start || !end || (start.h === 0 && start.m === 0 && end.h === 0 && end.m === 0)) {
        businessStatus = 'closed_after_hours';
      } else {
        const nowMins   = hour * 60 + minute;
        const startMins = start.h * 60 + start.m;
        const endMins   = end.h   * 60 + end.m;
        if (nowMins < startMins || nowMins >= endMins) {
          businessStatus = 'closed_after_hours';
        }
      }
    }

    // 5. Next-open text — when closed, compute the next business-day open time.
    let nextOpenText = '';
    if (businessStatus !== 'open') {
      nextOpenText = this.computeNextOpenText(loc, holidaySetID, noHoursOnHolidays, nowPT, snap.holidays);
    }

    return { business_status: businessStatus, holiday_name: holidayName, next_open_text: nextOpenText };
  }

  /**
   * Walk forward from nowPT up to 14 days to find the next open business day/time,
   * respecting per-weekday hours and the holiday set. Returns a plain-English string
   * like "today at 8 AM Pacific", "tomorrow at 8 AM Pacific", "Monday at 8 AM Pacific",
   * or "the next business day at 8 AM Pacific" for horizons beyond a week.
   */
  private computeNextOpenText(
    loc: any,
    holidaySetID: number | null,
    noHoursOnHolidays: boolean,
    nowPT: Date,
    snapshotHolidays: Map<string, string>,
  ): string {
    const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const pad = (n: number) => String(n).padStart(2, '0');

    // Holidays come from the daily snapshot (covers the next 15 days).
    const holidayDates = new Set<string>(holidaySetID && noHoursOnHolidays ? snapshotHolidays.keys() : []);

    const parseTime = (raw: string): { h: number; m: number } | null => {
      const m = raw?.match?.(/T(\d{2}):(\d{2})/);
      return m ? { h: parseInt(m[1], 10), m: parseInt(m[2], 10) } : null;
    };

    const fmtTime = (h: number, m: number): string => {
      const hour12 = h === 0 ? 12 : (h > 12 ? h - 12 : h);
      const ampm   = h >= 12 ? 'PM' : 'AM';
      return m === 0 ? `${hour12} ${ampm}` : `${hour12}:${pad(m)} ${ampm}`;
    };

    for (let i = 0; i <= 14; i++) {
      const d = new Date(nowPT);
      d.setDate(d.getDate() + i);
      const dayKey   = dayNames[d.getDay()];
      const startRaw = loc[`${dayKey}BusinessHoursStartTime`] || '';
      const endRaw   = loc[`${dayKey}BusinessHoursEndTime`]   || '';
      const start    = parseTime(startRaw);
      const end      = parseTime(endRaw);
      // Skip non-business days (no hours set or zero span).
      if (!start || !end) continue;
      if (start.h === 0 && start.m === 0 && end.h === 0 && end.m === 0) continue;
      // Skip holidays.
      const dateKey = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
      if (holidayDates.has(dateKey)) continue;
      // For today, only count it if we haven't reached the start time yet.
      if (i === 0) {
        const nowMins   = nowPT.getHours() * 60 + nowPT.getMinutes();
        const startMins = start.h * 60 + start.m;
        if (nowMins >= startMins) continue;
      }

      const timeStr = fmtTime(start.h, start.m);
      let dayDesc: string;
      if (i === 0)      dayDesc = 'today';
      else if (i === 1) dayDesc = 'tomorrow';
      else if (i < 7)   dayDesc = dayKey.charAt(0).toUpperCase() + dayKey.slice(1);
      else              dayDesc = 'the next business day';
      return `${dayDesc} at ${timeStr} Pacific`;
    }

    return 'the next business day';
  }

  /**
   * Business status for an arbitrary FUTURE date (caller asks "are you open on X?").
   * Same data sources and semantics as getBusinessStatus (default internal location,
   * holiday set, per-weekday hours) so the two can never disagree about the schedule.
   * Returns a schedule-level answer (no time-of-day component).
   */
  async checkDateHours(dateStr: string): Promise<{
    date: string; day_of_week: string; status: string; holiday_name: string; hours: string;
  }> {
    const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) {
      throw new Error('date must be YYYY-MM-DD');
    }
    const d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    // Reject rollover dates (JS Date turns 2026-02-31 into March 3 rather than erroring).
    if (isNaN(d.getTime()) ||
        d.getFullYear() !== parseInt(m[1], 10) ||
        d.getMonth()    !== parseInt(m[2], 10) - 1 ||
        d.getDate()     !== parseInt(m[3], 10)) {
      throw new Error('invalid date');
    }

    const client = await this.ensureClient();
    const locResult = await client.internalLocationWithBusinessHours.list({});
    const locations = (locResult.data as any[]) || [];
    if (locations.length === 0) {
      throw new Error('No internal location configured in Autotask');
    }
    const loc               = locations.find((l: any) => l.isDefault) || locations[0];
    const holidaySetID      = loc.holidaySetID      ?? null;
    const noHoursOnHolidays = loc.noHoursOnHolidays ?? true;

    const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const dayKey   = dayNames[d.getDay()];
    // Holiday check for that date (same entity + filter shape as getBusinessStatus).
    let holidayName = '';
    if (holidaySetID && noHoursOnHolidays) {
      const dayStart = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
      const dayEnd   = `${m[1]}-${m[2]}-${m[3]}T23:59:59Z`;
      // Array-form filter: see F37 note in getBusinessStatus.
      const holResult = await client.holidays.list({
        filter: [
          { op: 'eq',  field: 'holidaySetID', value: holidaySetID },
          { op: 'gte', field: 'holidayDate',  value: dayStart },
          { op: 'lte', field: 'holidayDate',  value: dayEnd },
        ] as any
      });
      const holidays = (holResult.data as any[]) || [];
      if (holidays.length > 0) {
        holidayName = holidays[0].holidayName || 'company holiday';
      }
    }

    const parseTime = (raw: string): { h: number; mm: number } | null => {
      const t = raw?.match?.(/T(\d{2}):(\d{2})/);
      return t ? { h: parseInt(t[1], 10), mm: parseInt(t[2], 10) } : null;
    };
    const fmtTime = (h: number, mm: number): string => {
      const hour12 = h === 0 ? 12 : (h > 12 ? h - 12 : h);
      const ampm   = h >= 12 ? 'PM' : 'AM';
      return mm === 0 ? `${hour12} ${ampm}` : `${hour12}:${String(mm).padStart(2, '0')} ${ampm}`;
    };

    const start = parseTime(loc[`${dayKey}BusinessHoursStartTime`] || '');
    const end   = parseTime(loc[`${dayKey}BusinessHoursEndTime`]   || '');
    const hasHours = !!(start && end && !(start.h === 0 && start.mm === 0 && end.h === 0 && end.mm === 0));

    let status: string;
    let hours = '';
    if (holidayName) {
      status = 'closed_holiday';
    } else if (d.getDay() === 0 || d.getDay() === 6) {
      status = 'closed_weekend';
    } else if (!hasHours) {
      status = 'closed';
    } else {
      status = 'open';
      hours = `${fmtTime(start!.h, start!.mm)} to ${fmtTime(end!.h, end!.mm)} Pacific`;
    }

    return {
      date: `${m[1]}-${m[2]}-${m[3]}`,
      day_of_week: dayKey.charAt(0).toUpperCase() + dayKey.slice(1),
      status,
      holiday_name: holidayName,
      hours,
    };
  }
}
