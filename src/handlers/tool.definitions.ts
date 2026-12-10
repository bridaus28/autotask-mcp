// Autotask Tool Definitions
// Declarative schema definitions for all MCP tools

import { McpTool } from './tool.handler.js';

// Receptionist (Ivy) tool profile: the only tools served when a request
// carries the X-Tool-Profile: receptionist header. Keep in lockstep with
// the ElevenLabs per-tool approvals (sync_tool_approvals.py in the Ivy folder).
export const RECEPTIONIST_TOOL_NAMES: ReadonlySet<string> = new Set([
  'think',
  'autotask_search_contacts', 'autotask_get_contact',
  'autotask_search_companies',
  'autotask_search_tickets', 'autotask_get_ticket_details',
  'autotask_create_ticket', 'autotask_create_ticket_note', 'autotask_update_ticket',
  'autotask_get_field_info', 'autotask_list_ticket_statuses', 'autotask_list_ticket_priorities',
  'autotask_lookup_tech_status', 'autotask_search_resources',
  'autotask_check_date_hours',
  'autotask_create_contact', 'autotask_create_company',
]);

export const TOOL_DEFINITIONS: McpTool[] = [
  // Reasoning scratchpad (Anthropic "think" tool pattern; no-op server-side).
  // In voice agents tool arguments are never spoken, so this gives the model
  // a silent channel for the pre-action reasoning it would otherwise narrate.
  {
    name: 'think',
    description: 'A scratchpad: it logs a thought and nothing else — no lookup, no record change. Use it as a place for private reasoning: when a result surprises you, information conflicts, or the right move isn\'t obvious. If the next step is routine or already clear, just act.',
    inputSchema: {
      type: 'object',
      properties: {
        thought: {
          type: 'string',
          description: 'A thought to think about.'
        }
      },
      required: ['thought']
    }
  },

  // Connection testing
  {
    name: 'autotask_test_connection',
    description: 'Test the connection to the Autotask API. Returns success or failure. Not intended for use in normal workflows — use for diagnostics and connectivity checks only.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },

  // Company tools
  {
    name: 'autotask_search_companies',
    description: 'Search for companies (accounts) in Autotask. When id is provided, returns exactly one company record and all other parameters are ignored. When searching by name, searchTerm performs a case-insensitive contains match against companyName only — it does not search address, phone, or other fields. Returns 25 results per page by default. Search results are internal work and not reported to the caller. When a multi-word searchTerm returns 0, the server automatically retries with distinctive single words from it and marks the result with a summary.hint; treat hinted results as candidates to confirm, not confirmed matches. If the result is still zero, ask the caller once to spell the name. When the search returns no results matching the caller-stated company, proceed to UNVERIFIED INTAKE on companyID 0 per kb_identity_sop. When the search returns a candidate, confirm silently against the caller\'s independently-stated company name — even on a single result. On match, proceed to lock the contact within that company per existing flow. On mismatch, treat as no match.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'number',
          description: 'Fetch a single company by its Autotask integer ID. When provided, all other parameters are ignored and exactly one company record is returned.'
        },
        searchTerm: {
          type: 'string',
          description: 'The company name in full, as you have it. Do not pre-reduce it to a single word: matching is a literal contains match against companyName only, and when a multi-word term returns zero the server automatically retries with the distinctive words from it and flags the result with a hint. Pre-shortening the term discards that retry. Do not pass phone numbers, addresses, or other non-name values here.'
        },
        isActive: {
          type: 'boolean',
          description: 'Omit this to search active companies only, which is the default and is what you want in nearly every case. Inactive companies do exist in this instance and are former or closed accounts; pass false to search those instead. There is no mode that returns both. An inactive company is history, not a match for a caller with a current need, so the one reason to reach for one is a caller asking to reactivate a former account.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 200)',
          minimum: 1,
          maximum: 200
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_create_company',
    description: 'Create a new company (account) in Autotask. companyName, customer_type, and phone are required. customer_type: "residential" for home customers (companyName = "Lastname, Firstname" from the caller\'s name; routing classification is set server-side), "business" (companyName = the company\'s stated name, spelled by the caller), or "vendor" for a supplier, recycler, carrier or other outside party that is not a customer (companyName as stated; type and classification set server-side). phone must be the number the caller is calling from, never a placeholder — it lets future calls recognize this customer. companyType is an optional picklist integer (defaults to 1 = Customer); use autotask_get_field_info with entityType "Companies" for other valid values. Do NOT search for or pass ownerResourceID — the server assigns the account owner automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        companyName: {
          type: 'string',
          description: 'Company name'
        },
        customer_type: {
          type: 'string',
          enum: ['business', 'residential', 'vendor'],
          description: 'Required. business = a customer company; residential = a home customer; vendor = a supplier, recycler, carrier or other outside party that is not a customer. Residential accounts are auto-classified for Home Support routing. Ask the caller if not already clear from the conversation.'
        },
        companyType: {
          type: 'number',
          description: 'Company type picklist integer ID. Use autotask_get_field_info to find valid values.'
        },
        phone: {
          type: 'string',
          description: 'Company main phone number'
        },
        address1: {
          type: 'string',
          description: 'Street address line 1'
        },
        city: {
          type: 'string',
          description: 'City'
        },
        state: {
          type: 'string',
          description: 'State or province'
        },
        postalCode: {
          type: 'string',
          description: 'Postal or ZIP code'
        },
        ownerResourceID: {
          type: 'number',
          description: 'Account owner resource ID. Normally omit — the server assigns the default owner. Do not call autotask_search_resources to populate this.'
        },
        isActive: {
          type: 'boolean',
          description: 'Whether the company is active. Defaults to true if omitted.'
        }
      },
      required: ['companyName', 'customer_type', 'phone']
    }
  },
  {
    name: 'autotask_update_company',
    description: 'Update an existing company (account) in Autotask. Only the fields you provide will be changed. id is required. To find a company\'s integer ID, use autotask_search_companies first.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'number',
          description: 'The integer ID of the company to update. Required.'
        },
        companyName: {
          type: 'string',
          description: 'New company name'
        },
        phone: {
          type: 'string',
          description: 'Main phone number'
        },
        address1: {
          type: 'string',
          description: 'Street address line 1'
        },
        city: {
          type: 'string',
          description: 'City'
        },
        state: {
          type: 'string',
          description: 'State or province'
        },
        postalCode: {
          type: 'string',
          description: 'Postal or ZIP code'
        },
        isActive: {
          type: 'boolean',
          description: 'Active status'
        }
      },
      required: ['id']
    }
  },

  // Contact tools
  {
    name: 'autotask_search_contacts',
    description: 'Search for contacts in Autotask by phone number or name. Two independent search modes - use only one per call. (1) phone: provide a complete phone number; the server extracts the last 4 digits, queries all three phone fields (phone, mobilePhone, alternatePhone) for candidates, then exact-matches the full number locally - pass only a real phone number, not names or other text. (2) searchTerm: a SINGLE token (last name OR first name OR email) that must appear inside one of firstName, lastName, or emailAddress — each field is checked separately, so a combined "First Last" string matches nothing. Use for name or email lookups when no phone number is available. To fetch a single contact by ID, use autotask_get_contact instead. Returns 25 results per page by default. Search results are internal work and not reported to the caller. When result count is 0, ask the caller once to spell the name letter-by-letter before retrying or pivoting. When the search returns no results matching the caller stated identity, the caller is not in this scope: proceed to UNVERIFIED INTAKE per kb_identity_sop. When the search returns a candidate, confirm silently against caller-provided details (name, company). On match, proceed to lock per existing flow. On mismatch, treat as no match.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'A single token to look up: pass last name only, OR first name only, OR email only. Contains-matched separately against firstName, lastName, and emailAddress — a combined "First Last" string (e.g. "Firstname Lastname") matches nothing because each field is checked alone. Do not use this for phone number lookups — use the phone parameter instead.'
        },
        phone: {
          type: 'string',
          description: 'A complete phone number to look up. Accepts any standard format (digits, dashes, parens, spaces). The server normalizes and exact-matches against contact phone, mobilePhone, and alternatePhone fields. Pass a real phone number only — not names, company names, or other text.'
        },
        companyID: {
          type: 'number',
          description: 'Filter results to contacts belonging to a specific company by its Autotask integer ID.'
        },
        isActive: {
          type: 'number',
          description: 'Filter by active status. 1 = active contacts only, 0 = inactive contacts only. Omit to return both.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 200)',
          minimum: 1,
          maximum: 200
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_get_contact',
    description: 'Fetch a single contact by their Autotask integer ID. Use this for the identity lock step - after narrowing candidates from autotask_search_contacts to one confirmed match. Returns the full contact record at data.contact including id, firstName, lastName, emailAddress, companyID, and primaryContact. The id field in the response is the authoritative contactId for the rest of the call.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: {
          type: 'number',
          description: 'The Autotask integer ID of the contact to retrieve. Required. Copy this exactly from the id field of the search result that produced your candidate - never reconstruct or shorten it.'
        }
      },
      required: ['contactId']
    }
  },
  {
    name: 'autotask_create_contact',
    description: 'Create a new contact in Autotask under an existing company. companyID, firstName, and lastName are required. For an account that already has contacts on file, always pass callerPhone; the server checks it against the account and will not add someone to a customer it does not match. If it refuses, open the ticket for the company with no contact attached and record who called \u2014 a technician attaches them afterwards. The contact\'s companyID must reference an active company — use autotask_search_companies to find valid company IDs. Receptionist flow: companyID 0 (the catch-all) is not a home for new contacts — for a new residential customer, create the residential company first (companyName "Lastname, Firstname" per COMPANY CREATION in kb_ivy_operations), then create the contact under it.',
    inputSchema: {
      type: 'object',
      properties: {
        companyID: {
          type: 'number',
          description: 'Integer ID of the company this contact belongs to. Required. Must reference an active company.'
        },
        firstName: {
          type: 'string',
          description: 'Contact first name'
        },
        lastName: {
          type: 'string',
          description: 'Contact last name'
        },
        emailAddress: {
          type: 'string',
          description: 'Contact email address. Optional: when omitted, the contact is automatically opted out of email workflows (solicitation, survey, bulk email, notifications) server-side.'
        },
        phone: {
          type: 'string',
          description: 'Contact primary phone number'
        },
        title: {
          type: 'string',
          description: 'Contact job title'
        },
        description: {
          type: 'string',
          description: 'Free-text notes attached to the contact record. Used for provenance tags (e.g. "[Ivy auto-added 2026-05-26]") and other internal notes about how or when the contact was created.'
        },
        callerPhone: {
          type: 'string',
          description: 'The number this caller is dialling from, exactly as given by the system caller id for this conversation. Not the number the caller reads out. Required whenever the company already has contacts on file; without it the contact will not be created.'
        }
      },
      required: ['companyID', 'firstName', 'lastName']
    }
  },

  // Ticket tools
  {
    name: 'autotask_search_tickets',
    description: 'Search for tickets in Autotask. searchTerm performs a beginsWith match against ticketNumber only — it accepts ticket number prefixes like "T20260101" and is not a free-text search. Search by the caller\'s contactID first; search the whole companyID only when the caller asks about a coworker\'s or the company\'s tickets. By default results are open tickets only — closed statuses (Complete, RMM Complete) are excluded unless you pass a status or a searchTerm. To reach completed work, pass status 5 (Complete) or the exact ticket number. Search results return a condensed ticket record (key fields only, description truncated to 200 chars) — use autotask_get_ticket_details for full content on a specific ticket. When filtering by company or contact without a date range, the tool searches the last 30 days; a date you pass can widen that to 90 days at most. Results are sorted newest-first, and at most the 25 newest are returned.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Ticket number or prefix to search for. Performs a beginsWith match against the ticketNumber field only. Pass the FULL ticket number when the caller gives you one (e.g. "T20260511.0088" returns that single ticket); pass a prefix (e.g. "T20260101") only when you want all tickets sharing that prefix. Do not pass symptom text, names, or descriptions here — this is a structured identifier field.'
        },
        contactID: {
          type: 'number',
          description: 'Filter tickets by contact integer ID. Returns all tickets where contactID matches. Combine with lastActivityAfter to narrow to recent tickets.'
        },
        companyID: {
          type: 'number',
          description: 'Filter tickets by company integer ID. Returns all tickets for that company regardless of which contact they belong to.'
        },
        status: {
          type: 'number',
          description: 'Filter by a single ticket status integer ID. Use autotask_list_ticket_statuses to find valid IDs for this instance. Omit to return open tickets only (closed statuses are excluded by default); pass 5 (Complete) to search completed work.'
        },
        assignedResourceID: {
          type: 'number',
          description: 'Filter by the integer ID of the assigned technician resource.'
        },
        unassigned: {
          type: 'boolean',
          description: 'Set to true to return only tickets with no assigned resource. Cannot be combined with assignedResourceID.'
        },
        createdAfter: {
          type: 'string',
          description: 'Return tickets created on or after this date. ISO format: YYYY-MM-DD or full ISO 8601 datetime.'
        },
        createdBefore: {
          type: 'string',
          description: 'Return tickets created on or before this date. ISO format: YYYY-MM-DD or full ISO 8601 datetime.'
        },
        lastActivityAfter: {
          type: 'string',
          description: 'Return tickets with last activity on or after this date. ISO format: YYYY-MM-DD or full ISO 8601 datetime. Useful for finding recently active tickets.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_get_ticket_details',
    description: 'Get detailed information for a specific ticket by its Autotask integer ID. By default (fullDetails: false) returns an optimized record with description truncated to 500 characters and resolution truncated to 300 characters — sufficient for most uses. Set fullDetails to true to retrieve the complete untruncated record. Use autotask_search_tickets first to find the ticket ID.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketID: {
          type: 'number',
          description: 'The Autotask integer ID of the ticket. Required. Any tool that returns a ticket exposes its primary id as the `id` field in the response (autotask_search_tickets, autotask_create_ticket, autotask_search_ticket_notes, etc.). Pass that `id` value here. If the caller gave you a ticket-number string (e.g. "T20260427.0027") and you don\'t have the `id` yet, run autotask_search_tickets({searchTerm: that string}) and use the `id` from the result.'
        },
        fullDetails: {
          type: 'boolean',
          description: 'Whether to return the full untruncated ticket record. Default false returns an optimized record with long text fields truncated.',
          default: false
        }
      },
      required: ['ticketID']
    }
  },
  {
    name: 'autotask_create_ticket',
    description: 'Create a new ticket in Autotask. companyID, title, description, status, and priority are required. Pass these integers directly — no picklist lookup needed: status: always 1 (New) for new tickets. priority: 2 (Medium) by default; 1 (High) for urgent, 4 (Critical) for security or down-systems, 3 (Low) for FYI. Do not assign the ticket to a technician — new tickets are left unassigned for dispatch. The queue is set by the server from the account (residential → Shop, unverified → Leads, business → Support 1); never pass queueID. contactID must belong to the same company as companyID.',
    inputSchema: {
      type: 'object',
      properties: {
        companyID: {
          type: 'number',
          description: 'Integer ID of the company the ticket belongs to. Required.'
        },
        title: {
          type: 'string',
          description: 'Ticket title: subject - problem or request - system. Customers see it on every email and text, so aim for 60 characters, never over 80. Subject: the person the ticket is about, spelled as on their contact record, or the device, site or company when no person is involved; start with [Unverified] when the caller\'s identity is unresolved. Problem or request: what is wrong or wanted in the caller\'s words, 40 characters at most ("Outlook not opening", "New user setup", "Access to N drive"), led by the issue, not a verb like troubleshoot, investigate, resolve, repair, fix, help or assist with. System: add only a specific product or device the middle does not already name; otherwise leave it off, so the title has two parts. A call with no issue states what is known: "Callback request, no issue given". No ticket numbers. Required.'
        },
        description: {
          type: 'string',
          description: 'Full ticket description. Required.'
        },
        status: {
          type: 'number',
          description: 'Ticket status picklist integer ID. Always 1 (New) for new tickets in this instance.'
        },
        priority: {
          type: 'number',
          description: 'Ticket priority picklist integer ID. 2 (Medium) by default; 1 (High) for urgent, 4 (Critical) for security or down-systems, 3 (Low) for FYI.'
        },
        contactID: {
          type: 'number',
          description: 'Integer ID of the contact on this ticket. Must belong to the same company as companyID.'
        }
      },
      required: ['companyID', 'title', 'description', 'status', 'priority']
    }
  },
  {
    name: 'autotask_update_ticket',
    description: 'Update an existing ticket in Autotask. Only the fields you provide will be changed — all other fields remain untouched. ticketId is required. Use autotask_list_ticket_statuses and autotask_list_ticket_priorities to find valid picklist IDs before setting status or priority; never guess a picklist integer. Do not assign tickets to technicians — resource assignment is handled by dispatch, not by this agent. Do not resolve or close tickets: never set status to Complete or RMM Complete, even when the caller says the problem is fixed. A caller reporting something is resolved is information to record with autotask_create_ticket_note; a technician decides when work is finished. Do not set Customer Noted to reopen a ticket before noting it: a customer-visible note (autotask_create_ticket_note with publish 1) moves the ticket to Customer Noted by itself and reopens it if Complete. A status the note leaves alone is kept on purpose; do not change it.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The Autotask integer ID of the ticket to update. Required. Any tool that returns a ticket exposes its primary id as the `id` field in the response (autotask_search_tickets, autotask_create_ticket, autotask_search_ticket_notes, etc.). Pass that `id` value here. If the caller gave you a ticket-number string (e.g. "T20260427.0027") and you don\'t have the `id` yet, run autotask_search_tickets({searchTerm: that string}) and use the `id` from the result.'
        },
        title: {
          type: 'string',
          description: 'New ticket title'
        },
        description: {
          type: 'string',
          description: 'New ticket description. Note: updating this field via the API overwrites any rich text formatting with plain text.'
        },
        status: {
          type: 'number',
          description: 'New status picklist integer ID. Use autotask_list_ticket_statuses to find valid IDs — never invent one. Do not set Complete or RMM Complete; closing a ticket is a technician decision, not a caller request.'
        },
        priority: {
          type: 'number',
          description: 'New priority picklist integer ID. Use autotask_list_ticket_priorities to find valid IDs.'
        },
        dueDateTime: {
          type: 'string',
          description: 'Due date and time in ISO 8601 format (e.g. 2026-03-15T17:00:00Z). All times are stored in UTC.'
        },
        contactID: {
          type: 'number',
          description: 'Integer ID of the contact on this ticket. Must belong to the same company as the ticket.'
        }
      },
      required: ['ticketId']
    }
  },

  // Time entry tools
  {
    name: 'autotask_create_time_entry',
    description: 'Create a time entry in Autotask against a ticket, task, or project. resourceID, dateWorked, hoursWorked, and summaryNotes are required. Exactly one of ticketID, taskID, or projectID must be provided to associate the entry. dateWorked format is YYYY-MM-DD. All datetime fields are stored in UTC.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketID: {
          type: 'number',
          description: 'Ticket ID to log time against. Provide exactly one of ticketID, taskID, or projectID.'
        },
        taskID: {
          type: 'number',
          description: 'Task ID to log time against. Provide exactly one of ticketID, taskID, or projectID.'
        },
        resourceID: {
          type: 'number',
          description: 'Integer ID of the resource (user) logging the time. Required.'
        },
        dateWorked: {
          type: 'string',
          description: 'Date the work was performed. Format: YYYY-MM-DD. Required.'
        },
        startDateTime: {
          type: 'string',
          description: 'Start date and time in ISO 8601 format.'
        },
        endDateTime: {
          type: 'string',
          description: 'End date and time in ISO 8601 format.'
        },
        hoursWorked: {
          type: 'number',
          description: 'Number of hours worked. Required.'
        },
        summaryNotes: {
          type: 'string',
          description: 'Summary of work performed. Required.'
        },
        internalNotes: {
          type: 'string',
          description: 'Internal notes not visible to clients.'
        }
      },
      required: ['resourceID', 'dateWorked', 'hoursWorked', 'summaryNotes']
    }
  },

  // Project tools
  {
    name: 'autotask_search_projects',
    description: 'Search for projects in Autotask. searchTerm performs a contains match against the project name field. Filter by companyID to find all projects for a specific company, or by projectLeadResourceID to find projects assigned to a specific resource. Returns 25 results per page by default.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Partial or full project name to search for. Performs a contains match against the project name field.'
        },
        companyID: {
          type: 'number',
          description: 'Filter by company integer ID. Returns all projects for that company.'
        },
        status: {
          type: 'number',
          description: 'Filter by project status picklist integer ID.'
        },
        projectLeadResourceID: {
          type: 'number',
          description: 'Filter by the integer ID of the project lead resource.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_create_project',
    description: 'Create a new project in Autotask. companyID, projectName, and status are required. status is a picklist integer (1=New, 2=In Progress, 5=Complete). startDate and endDate use YYYY-MM-DD format.',
    inputSchema: {
      type: 'object',
      properties: {
        companyID: {
          type: 'number',
          description: 'Integer ID of the company this project belongs to. Required.'
        },
        projectName: {
          type: 'string',
          description: 'Project name. Required.'
        },
        description: {
          type: 'string',
          description: 'Project description.'
        },
        status: {
          type: 'number',
          description: 'Project status picklist integer (1=New, 2=In Progress, 5=Complete). Required.'
        },
        startDate: {
          type: 'string',
          description: 'Project start date in YYYY-MM-DD format.'
        },
        endDate: {
          type: 'string',
          description: 'Project end date in YYYY-MM-DD format.'
        },
        projectLeadResourceID: {
          type: 'number',
          description: 'Integer ID of the project manager resource.'
        },
        estimatedHours: {
          type: 'number',
          description: 'Estimated total hours for the project.'
        }
      },
      required: ['companyID', 'projectName', 'status']
    }
  },

  // Resource tools
  {
    name: 'autotask_search_resources',
    description: 'Search for resources (Autotask users — technicians, staff, contractors) in Autotask. searchTerm performs a contains match across firstName, lastName, and email simultaneously. Use isActive to filter to active users only. Returns 25 results per page by default. When a search returns no match, the search did not find an active record. The named person may still exist (former employee, record gap, spelling variant); a phonetic retry can surface the spelling case. A no-match is missing data, not confirmed absence. Continue with the caller\'s request per your SOP.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Partial or full name or email to search for. Performs a contains match across firstName, lastName, and email fields simultaneously.'
        },
        isActive: {
          type: 'boolean',
          description: 'Filter by active status. True returns only active resources. Omit to return both active and inactive.'
        },
        resourceType: {
          type: 'number',
          description: 'Filter by resource type picklist integer (1=Employee, 2=Contractor, 3=Temporary).'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_lookup_tech_status',
    description: 'Look up a technician by name and return their availability status in one call. Available only when business_status is "open". When closed, do not call this tool — take a message or open a ticket directly. Use this when a caller asks for a specific tech by first name. The returned status field tells you what to do next:\n- "available": tech is reachable now — proceed to resolve_transfer_extension with officeExtension and transfer.\n- "not_available": tech is on the team but not reachable right now — take a message or open a ticket. Do not say cause.\n- "no_match": no exact spelling match in the resource list. The named person may still exist (former employee, record gap, spelling variant); a phonetic retry can surface the spelling case. A no-match is missing data, not confirmed absence — keep that internal. Pivot to the caller\'s need: take a message for the named person, or ask what the call is about and route by reason.\n- "ambiguous": multiple matches. The team\'s makeup is yours to know. Take a message for the named tech, or route by reason via standard queue gating.\n- "no_extension": tech is on the team but not phone-routable — take a message or open a ticket.\n- "presence_unavailable": could not check status — take a message or open a ticket.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'First name (or distinctive identifier) of the technician the caller asked for.'
        }
      },
      required: ['searchTerm']
    }
  },

  {
    name: 'autotask_check_date_hours',
    description: 'Check whether the office is open on a SPECIFIC CALENDAR DATE (holidays, weekends, business hours). Use when a caller asks about hours or open/closed status for a future date ("are you open on Friday July 3rd?", "what are your hours Monday?", "are you open over Thanksgiving?"). Resolve the caller\'s spoken date to YYYY-MM-DD using system__time before calling. Answer from the result — never guess holiday hours. status values: "open" (hours field says the hours), "closed_holiday" (holiday_name says which holiday), "closed_weekend", "closed". For TODAY\'s live status keep using the business_status dynamic variable, not this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        date: {
          type: 'string',
          description: 'The calendar date to check, formatted YYYY-MM-DD.'
        }
      },
      required: ['date']
    }
  },

  // Ticket Notes tools
  {
    name: 'autotask_get_ticket_note',
    description: 'Get a specific note on a ticket by ticket ID and note ID. Both IDs are required. Use autotask_search_ticket_notes to list notes and find note IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The integer ID of the ticket.'
        },
        noteId: {
          type: 'number',
          description: 'The integer ID of the note to retrieve.'
        }
      },
      required: ['ticketId', 'noteId']
    }
  },
  {
    name: 'autotask_search_ticket_notes',
    description: 'List all notes on a specific ticket. Returns notes in default page size order. Use autotask_get_ticket_note to retrieve a specific note by ID.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The integer ID of the ticket to retrieve notes for. Required.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: ['ticketId']
    }
  },
  {
    name: 'autotask_create_ticket_note',
    description: 'Add a note to an existing ticket. ticketId and description are required. noteType controls the note category (1=General is the standard choice). publish controls visibility — values are instance-specific; on our tenant: 1=All Autotask Users, 2=Internal Only, 3=client portal (unverified). Verify picklist labels in your tenant before relying on these. With publish 1 the note also moves the ticket to Customer Noted, reopening it if it is Complete, and the reply says so; do not change the status before or after. A status the note leaves alone is kept on purpose.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The Autotask integer ID of the ticket. Required. Any tool that returns a ticket exposes its primary id as the `id` field in the response (autotask_search_tickets, autotask_create_ticket, autotask_search_ticket_notes, etc.). Pass that `id` value here. If the caller gave you a ticket-number string (e.g. "T20260427.0027") and you don\'t have the `id` yet, run autotask_search_tickets({searchTerm: that string}) and use the `id` from the result.'
        },
        title: {
          type: 'string',
          description: 'Note title or subject line.'
        },
        description: {
          type: 'string',
          description: 'Note content. Required.'
        },
        noteType: {
          type: 'number',
          description: 'Note type picklist integer. 1=General, 2=Appointment, 3=Task, 4=Ticket, 5=Project, 6=Opportunity. Use 1 (General) for standard call notes.'
        },
        publish: {
          type: 'number',
          description: 'Visibility level (instance-specific picklist). On our tenant: 1=All Autotask Users, 2=Internal Only, 3=client portal (unverified). Default to 1: notes you create during a call are caller-facing — the caller\'s words, callback requests, status updates the customer expects on their portal. Use 2 for private operational notes (your own ambiguity flags, internal-only context).'
        }
      },
      required: ['ticketId', 'description']
    }
  },

  // Project Notes tools
  {
    name: 'autotask_get_project_note',
    description: 'Get a specific note on a project by project ID and note ID. Both IDs are required. Use autotask_search_project_notes to list notes and find note IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'number',
          description: 'The integer ID of the project.'
        },
        noteId: {
          type: 'number',
          description: 'The integer ID of the note to retrieve.'
        }
      },
      required: ['projectId', 'noteId']
    }
  },
  {
    name: 'autotask_search_project_notes',
    description: 'List all notes on a specific project. Returns notes in default page size order.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'number',
          description: 'The integer ID of the project to retrieve notes for. Required.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: ['projectId']
    }
  },
  {
    name: 'autotask_create_project_note',
    description: 'Add a note to an existing project. projectId and description are required. noteType controls the note category (1=General is the standard choice).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'number',
          description: 'The integer ID of the project to add the note to. Required.'
        },
        title: {
          type: 'string',
          description: 'Note title or subject line.'
        },
        description: {
          type: 'string',
          description: 'Note content. Required.'
        },
        noteType: {
          type: 'number',
          description: 'Note type picklist integer. 1=General, 2=Appointment, 3=Task, 4=Ticket, 5=Project, 6=Opportunity.'
        }
      },
      required: ['projectId', 'description']
    }
  },

  // Company Notes tools
  {
    name: 'autotask_get_company_note',
    description: 'Get a specific note on a company by company ID and note ID. Both IDs are required. Use autotask_search_company_notes to list notes and find note IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        companyId: {
          type: 'number',
          description: 'The integer ID of the company.'
        },
        noteId: {
          type: 'number',
          description: 'The integer ID of the note to retrieve.'
        }
      },
      required: ['companyId', 'noteId']
    }
  },
  {
    name: 'autotask_search_company_notes',
    description: 'List all notes on a specific company. Returns notes in default page size order.',
    inputSchema: {
      type: 'object',
      properties: {
        companyId: {
          type: 'number',
          description: 'The integer ID of the company to retrieve notes for. Required.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: ['companyId']
    }
  },
  {
    name: 'autotask_create_company_note',
    description: 'Add a note to an existing company record. companyId and description are required.',
    inputSchema: {
      type: 'object',
      properties: {
        companyId: {
          type: 'number',
          description: 'The integer ID of the company to add the note to. Required.'
        },
        title: {
          type: 'string',
          description: 'Note title or subject line.'
        },
        description: {
          type: 'string',
          description: 'Note content. Required.'
        },
        actionType: {
          type: 'number',
          description: 'Action type picklist integer for the note. Use autotask_get_field_info to find valid values.'
        }
      },
      required: ['companyId', 'description']
    }
  },

  // Ticket Attachments tools
  {
    name: 'autotask_get_ticket_attachment',
    description: 'Get a specific attachment on a ticket by ticket ID and attachment ID. Both IDs are required. Set includeData to true to retrieve the base64-encoded file content — omit or set false to retrieve metadata only.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The integer ID of the ticket.'
        },
        attachmentId: {
          type: 'number',
          description: 'The integer ID of the attachment to retrieve.'
        },
        includeData: {
          type: 'boolean',
          description: 'Whether to include base64-encoded file content in the response. Default false returns metadata only.',
          default: false
        }
      },
      required: ['ticketId', 'attachmentId']
    }
  },
  {
    name: 'autotask_search_ticket_attachments',
    description: 'List all attachments on a specific ticket. Returns attachment metadata — use autotask_get_ticket_attachment with includeData: true to retrieve file content for a specific attachment.',
    inputSchema: {
      type: 'object',
      properties: {
        ticketId: {
          type: 'number',
          description: 'The integer ID of the ticket to list attachments for. Required.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 10, max: 50)',
          minimum: 1,
          maximum: 50
        }
      },
      required: ['ticketId']
    }
  },

  // Expense Reports tools
  {
    name: 'autotask_get_expense_report',
    description: 'Get a specific expense report by its Autotask integer ID.',
    inputSchema: {
      type: 'object',
      properties: {
        reportId: {
          type: 'number',
          description: 'The integer ID of the expense report to retrieve. Required.'
        }
      },
      required: ['reportId']
    }
  },
  {
    name: 'autotask_search_expense_reports',
    description: 'Search for expense reports in Autotask. Filter by submitter resource ID or status. Returns 25 results per page by default. Status values: 1=New, 2=Submitted, 3=Approved, 4=Paid, 5=Rejected, 6=InReview.',
    inputSchema: {
      type: 'object',
      properties: {
        submitterId: {
          type: 'number',
          description: 'Filter by the integer ID of the submitting resource.'
        },
        status: {
          type: 'number',
          description: 'Filter by status integer (1=New, 2=Submitted, 3=Approved, 4=Paid, 5=Rejected, 6=InReview).'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_create_expense_report',
    description: 'Create a new expense report in Autotask. submitterId is required. weekEndingDate uses YYYY-MM-DD format. After creating the report, add line items using autotask_create_expense_item.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Expense report name or title.'
        },
        description: {
          type: 'string',
          description: 'Expense report description.'
        },
        submitterId: {
          type: 'number',
          description: 'Integer ID of the resource submitting this expense report. Required.'
        },
        weekEndingDate: {
          type: 'string',
          description: 'Week ending date in YYYY-MM-DD format.'
        }
      },
      required: ['submitterId']
    }
  },

  // Expense Item tools
  {
    name: 'autotask_create_expense_item',
    description: 'Add a line item to an existing expense report. expenseReportId, description, expenseDate, expenseCategory, and amount are required. expenseDate uses YYYY-MM-DD format. expenseCategory is a picklist integer — use autotask_get_field_info to find valid values. companyId defaults to 0 (internal) if not provided.',
    inputSchema: {
      type: 'object',
      properties: {
        expenseReportId: { type: 'number', description: 'The integer ID of the expense report to add this item to. Required.' },
        description: { type: 'string', description: 'Line item description. Required.' },
        expenseDate: { type: 'string', description: 'Date of the expense in YYYY-MM-DD format. Required.' },
        expenseCategory: { type: 'number', description: 'Expense category picklist integer ID. Required. Use autotask_get_field_info to find valid values.' },
        amount: { type: 'number', description: 'Expense amount in the account currency. Required.' },
        companyId: { type: 'number', description: 'Associated company integer ID. Use 0 for internal expenses.' },
        haveReceipt: { type: 'boolean', description: 'Whether a receipt is attached.' },
        isBillableToCompany: { type: 'boolean', description: 'Whether this expense is billable to a client company.' },
        isReimbursable: { type: 'boolean', description: 'Whether this expense is reimbursable to the submitter.' },
        paymentType: { type: 'number', description: 'Payment type picklist integer ID.' }
      },
      required: ['expenseReportId', 'description', 'expenseDate', 'expenseCategory', 'amount']
    }
  },

  // Quotes tools
  {
    name: 'autotask_get_quote',
    description: 'Get a specific quote by its Autotask integer ID.',
    inputSchema: {
      type: 'object',
      properties: {
        quoteId: {
          type: 'number',
          description: 'The integer ID of the quote to retrieve. Required.'
        }
      },
      required: ['quoteId']
    }
  },
  {
    name: 'autotask_search_quotes',
    description: 'Search for quotes in Autotask. Filter by company, contact, or opportunity integer IDs. searchTerm performs a contains match against the quote description field — it does not search quote name or number.',
    inputSchema: {
      type: 'object',
      properties: {
        companyId: {
          type: 'number',
          description: 'Filter by company integer ID.'
        },
        contactId: {
          type: 'number',
          description: 'Filter by contact integer ID.'
        },
        opportunityId: {
          type: 'number',
          description: 'Filter by opportunity integer ID.'
        },
        searchTerm: {
          type: 'string',
          description: 'Partial text to search for. Performs a contains match against the quote description field only.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_create_quote',
    description: 'Create a new quote in Autotask. companyId is required. effectiveDate and expirationDate use YYYY-MM-DD format.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Quote name or title.'
        },
        description: {
          type: 'string',
          description: 'Quote description.'
        },
        companyId: {
          type: 'number',
          description: 'Integer ID of the company this quote is for. Required.'
        },
        contactId: {
          type: 'number',
          description: 'Integer ID of the contact this quote is addressed to.'
        },
        opportunityId: {
          type: 'number',
          description: 'Integer ID of the associated opportunity.'
        },
        effectiveDate: {
          type: 'string',
          description: 'Quote effective date in YYYY-MM-DD format.'
        },
        expirationDate: {
          type: 'string',
          description: 'Quote expiration date in YYYY-MM-DD format.'
        }
      },
      required: ['companyId']
    }
  },

  // Configuration Item tools
  {
    name: 'autotask_search_configuration_items',
    description: 'Search for configuration items (assets, CIs) in Autotask. searchTerm performs a contains match against the configuration item name. Filter by companyID to find all assets for a specific company, or by productID to find items of a specific product type.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Partial or full name to search for. Performs a contains match against the configuration item name field.'
        },
        companyID: {
          type: 'number',
          description: 'Filter by company integer ID. Returns all configuration items for that company.'
        },
        isActive: {
          type: 'boolean',
          description: 'Filter by active status. Omit to return both active and inactive items.'
        },
        productID: {
          type: 'number',
          description: 'Filter by product integer ID.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },

  // Contract tools
  {
    name: 'autotask_search_contracts',
    description: 'Search for contracts in Autotask. searchTerm performs a contains match against contract name. Filter by companyID or status. Status values: 1=In Effect, 3=Terminated.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Partial or full contract name to search for. Performs a contains match against the contract name field.'
        },
        companyID: {
          type: 'number',
          description: 'Filter by company integer ID.'
        },
        status: {
          type: 'number',
          description: 'Filter by contract status integer (1=In Effect, 3=Terminated).'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },

  // Invoice tools
  {
    name: 'autotask_search_invoices',
    description: 'Search for invoices in Autotask. Filter by company integer ID, invoice number string, or voided status. No searchTerm parameter — use invoiceNumber for a specific invoice or companyID to list all invoices for a company.',
    inputSchema: {
      type: 'object',
      properties: {
        companyID: {
          type: 'number',
          description: 'Filter by company integer ID. Returns all invoices for that company.'
        },
        invoiceNumber: {
          type: 'string',
          description: 'Filter by invoice number string for a specific invoice.'
        },
        isVoided: {
          type: 'boolean',
          description: 'Filter by voided status. Omit to return both voided and non-voided invoices.'
        },
        pageSize: {
          type: 'number',
          description: 'Number of results to return (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },

  // Task tools
  {
    name: 'autotask_search_tasks',
    description: 'Search for tasks in Autotask. searchTerm performs a contains match against task title. Tasks belong to projects — filter by projectID to find all tasks within a specific project. Returns 25 results per page by default.',
    inputSchema: {
      type: 'object',
      properties: {
        searchTerm: {
          type: 'string',
          description: 'Partial or full task title to search for. Performs a contains match against the task title field.'
        },
        projectID: {
          type: 'number',
          description: 'Filter by project integer ID. Returns all tasks in that project.'
        },
        status: {
          type: 'number',
          description: 'Filter by task status picklist integer (1=New, 2=In Progress, 5=Complete).'
        },
        assignedResourceID: {
          type: 'number',
          description: 'Filter by the integer ID of the assigned resource.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 100)',
          minimum: 1,
          maximum: 100
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_create_task',
    description: 'Create a new task within an existing Autotask project. projectID, title, and status are required. status is a picklist integer (1=New, 2=In Progress, 5=Complete). startDateTime and endDateTime use ISO 8601 format.',
    inputSchema: {
      type: 'object',
      properties: {
        projectID: {
          type: 'number',
          description: 'Integer ID of the project this task belongs to. Required.'
        },
        title: {
          type: 'string',
          description: 'Task title. Required.'
        },
        description: {
          type: 'string',
          description: 'Task description.'
        },
        status: {
          type: 'number',
          description: 'Task status picklist integer (1=New, 2=In Progress, 5=Complete). Required.'
        },
        assignedResourceID: {
          type: 'number',
          description: 'Integer ID of the resource to assign this task to.'
        },
        estimatedHours: {
          type: 'number',
          description: 'Estimated hours to complete the task.'
        },
        startDateTime: {
          type: 'string',
          description: 'Task start date and time in ISO 8601 format.'
        },
        endDateTime: {
          type: 'string',
          description: 'Task end date and time in ISO 8601 format.'
        }
      },
      required: ['projectID', 'title', 'status']
    }
  },

  // Picklist / Queue tools
  {
    name: 'autotask_list_queues',
    description: 'List all ticket queues configured in this Autotask instance. Returns queue integer IDs and names. Use the returned IDs when filtering tickets by queue or assigning tickets to a queue. Queue IDs are instance-specific and vary between Autotask tenants.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'autotask_list_ticket_statuses',
    description: 'List all ticket status values configured in this Autotask instance. Returns status integer IDs and names. Status IDs are instance-specific — always query this tool before setting or filtering by ticket status rather than hardcoding IDs. Common statuses include New, In Progress, Complete, and RMM Complete but the exact IDs vary per tenant.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'autotask_list_ticket_priorities',
    description: 'List all ticket priority values configured in this Autotask instance. Returns priority integer IDs and names. Priority IDs are instance-specific — always query this tool before setting or filtering by ticket priority rather than hardcoding IDs.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: []
    }
  },
  {
    name: 'autotask_list_company_categories',
    description: 'List CompanyCategory rows (id, name, isActive) from this Autotask instance. CompanyCategories is the routable customer-type classifier on each Company record (companyCategoryID). Examples include "Commercial" and "Residential". Use this to resolve a companyCategoryID to a human-readable name, or to discover the full set of categories on this tenant. Categories are reference data, not picklist values, and are tenant-specific.',
    inputSchema: {
      type: 'object',
      properties: {
        activeOnly: {
          type: 'boolean',
          description: 'When true, return only categories where isActive is true. Defaults to false (returns all rows).'
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_get_field_info',
    description: 'Get field definitions for an Autotask entity type, including all picklist values with their integer IDs and labels. Use this to discover valid values for any picklist field before creating or updating records. entityType must match the Autotask REST API entity name exactly (e.g. "Tickets", "Companies", "Contacts", "Projects"). Optionally filter to a specific field by name.',
    inputSchema: {
      type: 'object',
      properties: {
        entityType: {
          type: 'string',
          description: 'The Autotask REST API entity type name (e.g. "Tickets", "Companies", "Contacts", "Projects", "Resources"). Must match the API entity name exactly. The Companies entity is always "Companies" in the REST API regardless of how it appears in the Autotask UI.'
        },
        fieldName: {
          type: 'string',
          description: 'Optional: return information for a specific field only. If omitted, returns a summary of all fields for the entity.'
        }
      },
      required: ['entityType']
    }
  },

  // Billing Items tools
  {
    name: 'autotask_search_billing_items',
    description: 'Search for billing items in Autotask. Billing items represent approved and posted billable entries from the Approve and Post workflow — they are the finalized billable records associated with time entries, expenses, and charges. Filter by company, ticket, project, contract, or invoice integer IDs, or by posted date range. Returns 25 results per page by default.',
    inputSchema: {
      type: 'object',
      properties: {
        companyId: {
          type: 'number',
          description: 'Filter by company integer ID.'
        },
        ticketId: {
          type: 'number',
          description: 'Filter by ticket integer ID.'
        },
        projectId: {
          type: 'number',
          description: 'Filter by project integer ID.'
        },
        contractId: {
          type: 'number',
          description: 'Filter by contract integer ID.'
        },
        invoiceId: {
          type: 'number',
          description: 'Filter by invoice integer ID.'
        },
        postedAfter: {
          type: 'string',
          description: 'Return billing items posted on or after this date. ISO format: YYYY-MM-DD.'
        },
        postedBefore: {
          type: 'string',
          description: 'Return billing items posted on or before this date. ISO format: YYYY-MM-DD.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },
  {
    name: 'autotask_get_billing_item',
    description: 'Get a specific billing item by its Autotask integer ID. Use autotask_search_billing_items to find billing item IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        billingItemId: {
          type: 'number',
          description: 'The integer ID of the billing item to retrieve. Required.'
        }
      },
      required: ['billingItemId']
    }
  },

  // Billing Item Approval Levels tools
  {
    name: 'autotask_search_billing_item_approval_levels',
    description: 'Search for billing item approval level records in Autotask. These records describe multi-level approval history for time entries in tenants that use tiered approval workflows. Filter by time entry ID, approver resource ID, approval level number, or approval date range.',
    inputSchema: {
      type: 'object',
      properties: {
        timeEntryId: {
          type: 'number',
          description: 'Filter by time entry integer ID.'
        },
        approvalResourceId: {
          type: 'number',
          description: 'Filter by the integer ID of the approving resource.'
        },
        approvalLevel: {
          type: 'number',
          description: 'Filter by approval level number (1, 2, 3, etc.).'
        },
        approvedAfter: {
          type: 'string',
          description: 'Return records approved on or after this date. ISO format: YYYY-MM-DD.'
        },
        approvedBefore: {
          type: 'string',
          description: 'Return records approved on or before this date. ISO format: YYYY-MM-DD.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  },

  // Time Entries search tool
  {
    name: 'autotask_search_time_entries',
    description: 'Search for time entries in Autotask. Filter by resource, ticket, project, or task integer IDs, date range, approval status, or billable flag. approvalStatus "unapproved" returns entries where billingApprovalDateTime is null (not yet posted); "approved" returns posted entries; omit or use "all" for no filter. billable: true returns billable entries only, false returns non-billable only. Returns 25 results per page by default.',
    inputSchema: {
      type: 'object',
      properties: {
        resourceId: {
          type: 'number',
          description: 'Filter by the integer ID of the resource (user) who logged the time.'
        },
        ticketId: {
          type: 'number',
          description: 'Filter by ticket integer ID.'
        },
        projectId: {
          type: 'number',
          description: 'Filter by project integer ID.'
        },
        taskId: {
          type: 'number',
          description: 'Filter by task integer ID.'
        },
        approvalStatus: {
          type: 'string',
          enum: ['unapproved', 'approved', 'all'],
          description: '"unapproved" = not yet posted (billingApprovalDateTime is null). "approved" = already posted. "all" or omit = no filter.'
        },
        billable: {
          type: 'boolean',
          description: 'Filter by billable status. true = billable entries only. false = non-billable entries only. Omit to return both.'
        },
        dateWorkedAfter: {
          type: 'string',
          description: 'Return entries worked on or after this date. ISO format: YYYY-MM-DD.'
        },
        dateWorkedBefore: {
          type: 'string',
          description: 'Return entries worked on or before this date. ISO format: YYYY-MM-DD.'
        },
        page: {
          type: 'number',
          description: 'Page number for pagination (default: 1)',
          minimum: 1
        },
        pageSize: {
          type: 'number',
          description: 'Results per page (default: 25, max: 500)',
          minimum: 1,
          maximum: 500
        }
      },
      required: []
    }
  }
];
