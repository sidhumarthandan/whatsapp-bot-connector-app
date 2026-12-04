# Meta WhatsApp Cloud API & OBA Verification: Executive Summary
### (Singapore Market & Compliance Edition)

---

## 1. Prerequisites Checklist (Singapore Entities)

* **Legal Entity Proof:** ACRA Business Profile / BizFile (Accounting and Corporate Regulatory Authority of Singapore) or Certificate of Incorporation (Pte Ltd / LLP). Must match company name exactly. Personal IC/Passport alone is rejected.
* **Address Proof:** Singapore corporate bank statement or commercial utility bill (SP Group / Singtel / StarHub) within the last 3 months (if address not on ACRA).
* **Website & Email:** Live HTTPS website showing company details; corporate domain email (e.g., `admin@company.sg` or `.com`). Free webmail (`@gmail.com`) is rejected.
* **Dedicated Phone Number:** Singapore (+65) or international number capable of receiving SMS/Voice OTP. Cannot be active on consumer WhatsApp or WhatsApp Business mobile app.
* **OBA Notability Proof:** 3 to 5 articles from credible news/media outlets (e.g., Straits Times, Business Times, CNA, or recognized trade journals). PR releases and social media do not qualify.
* **Billing Card:** Corporate Credit/Debit Card added to Meta Business Manager for message billing (billed in SGD or USD).

---

## 2. Setup & OBA Workflow (8 Steps)

1. **Meta Business Portfolio:** Create portfolio at `business.facebook.com` and verify domain via DNS TXT record.
2. **Developer App:** Create a Business App at `developers.facebook.com`, add WhatsApp product, note App ID, App Secret, and WABA ID.
3. **Business Verification:** Go to *Security Center* -> *Start Verification*, upload ACRA BizFile, verify via corporate email OTP (takes 1–3 business days).
4. **Phone Registration & 2FA:** In *WhatsApp Manager*, add dedicated number, verify via OTP, and enable 6-digit Two-Step Verification PIN.
5. **Permanent Access Token:** In *Business Settings* -> *System Users*, create admin user, assign App & WABA full control, generate never-expiring token with `whatsapp_business_messaging` and `whatsapp_business_management`.
6. **Webhook & 30-Day Activity:** Set webhook URL (`/webhook/whatsapp`), verify token, subscribe to `messages`, and run active messaging for $\ge$ 30 days.
7. **Apply for OBA (Green Checkmark):** Under *Phone Numbers* -> *Profile* -> *Official Business Account*, submit website and 3–5 news links (takes 3–7 business days).
8. **Groups API Access:** Once OBA is approved, group creation endpoint unlocks (`POST /v21.0/{PHONE_NUMBER_ID}/groups`).

---

## 3. Official Groups API Limitations

* **Group Capacity:** Maximum **8 participants** per group (strictly enforced by Meta).
* **User Onboarding:** Users cannot be force-added; requires sending an approved **Group Invite Link Template**.
* **Target Use Case:** High-touch wealth advisory, family office support, private executive accounts.

---

## 4. Pricing Summary (Singapore +65 Rate Card)

* **Platform & OBA Fees:** 100% Free (S$0 / $0 USD for Meta Developer account, Business Verification, and OBA badge review).
* **Inbound Messages (User -> Bot):** Free (S$0.00 / $0.00 USD).
* **Service Messages (Bot replies inside 24h window):** First 1,000 conversations/month Free across the account, then **~S$0.0205** (~$0.0160 USD) / msg.
* **Utility Templates (Statements, Receipts, Balance Alerts):** **~S$0.0205** (~$0.0160 USD) / msg (no free tier).
* **Authentication Templates (OTPs, Login Verification):** **~S$0.0205** (~$0.0160 USD) / msg (no free tier).
* **Marketing Templates (Promotions, Broadcasts, Offers):** **~S$0.0937** (~$0.0732 USD) / msg (no free tier).
* **Taxes:** Statutory **Singapore GST (9%)** applies on Meta billing invoices.
* **Compliance (Singapore PDPA):** Marketing broadcasts to Singapore (+65) numbers must comply with Personal Data Protection Act (PDPA) Do Not Call (DNC) registry rules and include opt-out options.

---

## 5. Quick Comparison: Cloud API vs. Baileys (POC)

| Feature | Meta Cloud API | Baileys WhatsApp Web (POC) |
| :--- | :--- | :--- |
| **Verification Required** | Mandatory (ACRA BizFile + Domain) | None (Instant QR Scan) |
| **Official Green Badge** | Eligible via OBA | Not Available |
| **Max Group Size** | **8 Members Max** | **1,024 Members Max** |
| **Cost** | Per message rate card + 9% GST | 100% Free |
| **Account Ban Risk** | 0% (Official) | Medium (if abused for spam) |
| **Best Used For** | Official Brand / Enterprise Trust | Internal Groups, Communities, Fast POC |

---

## 6. Environment Keys (.env)

```env
PORT=3000
META_ACCESS_TOKEN=your_permanent_system_user_token
META_APP_SECRET=your_app_secret
META_VERIFY_TOKEN=your_verify_token
WHATSAPP_PHONE_NUMBER_ID=your_phone_number_id
WHATSAPP_BUSINESS_ACCOUNT_ID=your_waba_id
META_API_VERSION=v21.0
MAKE_WEBHOOK_URL=https://hook.eu1.make.com/your_token
ALLOWED_GROUPS=120363412761421819@g.us,120363413023543013@g.us
```
