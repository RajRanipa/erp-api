# Sales e-invoices and e-way bills through NIC

The direct NIC transport starts disabled. It supports IRN generation and a subsequent e-way bill request against an IRN. Local tests use mock responses and temporary keys. An accepted sandbox invoice, signed QR, e-way bill, and permission to use production still need verification with the taxpayer's account.

## Set up an isolated sandbox

1. Follow [NIC's developer portal](https://einv-apisandbox.nic.in/) to obtain API access, including the sandbox credentials, approved network access, assigned API URLs and authentication encryption public key. The [NIC release notes](https://einv-apisandbox.nic.in/release-notes.html) direct users to log in for the URLs. Use the URLs supplied to your account.
2. Use a test ERP company with the **sandbox seller GSTIN**, a sandbox buyer and fabricated invoice data in a separate database. A test company needs its own company ID. The client does not replace seller IDs or convert real invoices into test invoices.
3. Configure the API server's secret manager. Keep credentials out of the browser, source code, screenshots, request logs and chat. Use the API user's credentials supplied for that environment. Keep the production credentials separate.
4. Set `NIC_EINVOICE_ENV=sandbox` and configure every setting below. The example names apply to the sandbox.

| Server setting | Value |
| --- | --- |
| `NIC_SANDBOX_COMPANY_ID` | 24-character ERP company ObjectId for the test company |
| `NIC_SANDBOX_GSTIN` | Exact uppercase seller GSTIN authorized by NIC |
| `NIC_SANDBOX_CLIENT_ID`, `NIC_SANDBOX_CLIENT_SECRET` | NIC API client credentials |
| `NIC_SANDBOX_USERNAME`, `NIC_SANDBOX_PASSWORD` | NIC taxpayer API credentials |
| `NIC_SANDBOX_PUBLIC_KEY` | NIC authentication encryption RSA public key, SPKI base64 or PEM with real or escaped newlines. The invoice signature verification key has a separate purpose. |
| `NIC_SANDBOX_AUTH_URL` | Full HTTPS URL for the assigned v1.04 authentication endpoint ending in `/v1.04/auth` |
| `NIC_SANDBOX_IRN_URL` | Full HTTPS URL for the assigned v1.03 IRN endpoint ending in `/Invoice` |
| `NIC_SANDBOX_EWB_URL` | Full HTTPS URL for the assigned v1.03 e-way bill by IRN endpoint ending in `/ewaybill` |

The code allows sandbox hosts `einv-apisandbox.nic.in` and `einv-apisandbox2.nic.in`. Its production allowlist is `api.einvoice1.gst.gov.in`, `api.einvoice2.gst.gov.in`, `einvoice1.gst.gov.in` and `einvoice2.gst.gov.in`. This is a restriction in the ERP. NIC assigns the actual endpoints. If an assigned address differs, check the official portal and review the allowlist before use. The client blocks redirects, custom ports, embedded credentials, query parameters and fragments.

## Verify before production

- The configured status checks settings and company identity locally. It cannot confirm connectivity, permissions or taxpayer eligibility.
- Confirm the [authentication API](https://einv-apisandbox.nic.in/version1.04/authentication.html) works in the sandbox. The implementation follows the specification's `client_id` and `client_secret` headers. The [NIC Java example](https://einv-apisandbox.nic.in/sample-code-in-java.html) uses hyphens instead. Verify the header names for your assigned endpoint during onboarding. The server keeps session credentials in memory and reuses them until expiry.
- Generate a test [IRN](https://einv-apisandbox.nic.in/version1.03/generate-irn.html). Compare the registered number, document date, seller, buyer, totals, acknowledgement and signed QR against the portal. Check the signed result using the government's verification facility. The transport decrypts NIC responses and does not independently verify the JWS signatures.
- Generate a test [e-way bill by IRN](https://einv-apisandbox.nic.in/version1.03/ewaybill-generation-irn.html) for eligible goods. Confirm transport details, document number and validity on the portal. Test a rejected document and verify that an uncertain submission cannot be sent again automatically.
- After completing NIC onboarding and company approval, use `NIC_EINVOICE_ENV=production` and replace the `NIC_SANDBOX_` prefix with `NIC_PRODUCTION_` for every setting. Supply the production ERP company ID, GSTIN, keys, credentials and URLs. The same server configuration authorizes only one company and GSTIN at a time. Remove `NIC_EINVOICE_ENV` and restart the API to disable the transport.

## Interpret errors

| ERP code | Action |
| --- | --- |
| `NIC_NOT_CONFIGURED` | Check the environment, company, GSTIN, URLs and key. No document was sent. |
| `NIC_INVALID_REQUEST` | Check the seller, IRN and payload. No document was sent. |
| `NIC_AUTH_FAILED` | Verify credentials, encryption key, token settings and network access. The request stopped before document generation. |
| `NIC_REJECTED` | NIC returned a recognized validation error. Look up the numeric codes in [NIC's error list](https://einv-apisandbox.nic.in/api-error-codes-list.html). Review and correct the problem before retrying. |
| `NIC_OUTCOME_UNKNOWN` | **Stop and reconcile with NIC.** Check the registered document by supplier GSTIN, financial year, document type and number, or check the e-way bill by IRN. A timeout, duplicate, unknown error, non-success HTTP status or malformed response can leave an issued document on the portal. |

NIC may return a numeric or text status. For generation failures, the transport reads the error-code array from base64 JSON, JSON text or an already parsed array. It excludes raw upstream messages from ERP errors. Duplicate responses, including IRN codes `2150` and `2295` and e-way bill codes `2287`, `4002` and `4026`, always require reconciliation. Follow [NIC's guidance on duplicate requests](https://einv-apisandbox.nic.in/NoteonTopErrors.html). The transport makes no automatic retry and has no cancellation or retrieval API.
