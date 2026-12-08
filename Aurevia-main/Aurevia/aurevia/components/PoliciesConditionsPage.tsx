import InfoPage from '@/components/InfoPage';
import {getCurrentMandatoryTermsDocument} from '@/lib/managed-notice-policy';
import {CURRENT_TERMS_VERSION} from '@/lib/policy-consent';

export const dynamic='force-dynamic';

export default async function PoliciesConditionsPage(){
	const current=await getCurrentMandatoryTermsDocument();
	const publishedAt=current?.publishedAt?.toLocaleDateString();
	const sections=[
		...(current?.version?[{title:'Current published policy text',content:<p className="managed-policy-copy">{current.content}</p>}]:[]),
			{title:'1. Platform Terms of Use',content:<p>These conditions describe the current Aurevia application. Use the platform only for lawful, authorized purposes. Platform content is general information, not personalized investment, legal, tax, or financial advice or an offer to buy or sell an instrument.</p>},
			{title:'2. Account and access conditions',content:<p>Keep profile information accurate and use only accounts you are authorized to access. REAL and DEMO are existing account modes; S2 is a presentation label for Aurevia’s internal simulation environment and does not change account records or execution logic. Administrator functions are restricted to authorized administrator accounts.</p>},
			{title:'3. S2 simulated trading conditions',content:<p>S2 describes activity modeled and recorded inside Aurevia. DEMO activity uses practice funds with no cash value. REAL-mode orders use the Aurevia internal trading service and wallet ledger; they are not sent to an external exchange. An S2 order or fill is not an externally executed or settled transaction.</p>},
			{title:'4. REAL internal wallet and ledger conditions',content:<p>Wallet balances, trade entries, and account activity are records in Aurevia’s internal ledger. They do not by themselves establish external custody, a bank balance, or external payment settlement. Internal ledger entries remain subject to the platform’s review and account controls.</p>},
			{title:'5. Internal deposits and withdrawals',content:<p>Funding and withdrawal requests may require administrator review, account eligibility, and identity verification. Approval or an entry in the ledger is not proof of an external payment or payout. Withdrawal processing is manual where supported, and the platform does not represent that a request has settled externally.</p>},
			{title:'6. Internal transfers and beneficiaries',content:<p>Transfers and beneficiary features, where available, operate within Aurevia’s internal account records. Review the recipient, amount, currency, and confirmation details before submitting; an internal transfer is not an external bank transfer.</p>},
			{title:'7. Crypto deposit submission and manual verification',content:<p>Crypto deposit submissions are requests for review. A user-provided transaction reference or submitted evidence does not automatically credit an account. Supported submissions require the configured manual review and approval process before any internal ledger credit; do not treat an unapproved submission as credited or settled.</p>},
			{title:'8. Investment and market data disclosures',content:<p>Market prices and charts may be supplied by configured providers or identified as S2/internal reference data. Data availability, freshness, and price sources can vary. A displayed quote is not a guarantee of an executable price. Investing and trading involve risk, including loss of capital; returns and estimates are not guaranteed.</p>},
			{title:'9. Day2 simulation conditions',content:<p>Day2 is a separate, internal historical-market replay with a 48-hour session window. Its balances, positions, and results are virtual, separate from REAL and DEMO wallet records, and are not withdrawable or externally settled.</p>},
			{title:'10. Fees, limits, and transaction processing',content:<p>Applicable configured fees and limits are shown in the relevant workflow where available. Transaction status may remain pending while review or processing is incomplete. Check the displayed amount, currency, fee, recipient, and resulting balance before confirming; no unlisted fee or processing guarantee is created by these conditions.</p>},
			{title:'11. KYC and account verification',content:<p>Identity verification may be required for eligible services. Submitting identity details or documents does not itself approve an account; current review is manual. The platform does not claim that document checks perform automated AML, sanctions, authenticity, facial, or liveness screening.</p>},
			{title:'12. Privacy and personal data',content:<p>The Privacy Policy explains how the application handles account and identity information. Only submit information through the intended account workflows. Privacy information and any separately required privacy consent remain distinct from acceptance of these Policies & Conditions.</p>},
			{title:'13. Security and account responsibilities',content:<p>Protect passwords, authentication devices, one-time codes, and recovery methods. Do not share credentials or provider secrets. Contact support promptly about suspected unauthorized access and review available session and security controls.</p>},
			{title:'14. Loans and repayment conditions',content:<p>Where loan or community-finance features are available, applications are subject to the eligibility, review, repayment schedule, and terms shown in that feature. Submission is not approval, and no interest rate, funding commitment, or repayment outcome is promised by this document.</p>},
			{title:'15. Notifications and communications',content:<p>Account, security, and transaction notifications depend on the contact details, channel preferences, and service availability configured for the account. A notification is informational and does not replace checking the current transaction status in the platform.</p>},
			{title:'16. Service availability and limitations',content:<p>Market data, messaging, storage, and other features depend on configured services and may be delayed, unavailable, or limited. Historical provider-linked records do not mean new orders are sent to those providers. Aurevia does not represent that it is an external bank, custodian, brokerage, or payment settlement service.</p>},
			{title:'17. Complaints, disputes, and account restrictions',content:<p>Contact Aurevia Support through the support page to raise an account or transaction concern. Aurevia may restrict account access or pause a workflow for review, security, verification, or operational reasons. Keep relevant transaction references and do not submit passwords or authentication codes in a complaint.</p>},
			{title:'18. Policy updates and acceptance',content:<p>The current version is published in this document and may be updated by an authorized administrator. Where renewed acceptance is required, the account will be asked to review and accept the current version before continuing. Acceptance records are associated with the account, policy version, and timestamp; previous records are retained for audit history.</p>},
		];

	return <InfoPage
		eyebrow={`POLICY VERSION ${current?.version||CURRENT_TERMS_VERSION}`}
		title="Aurevia Policies & Conditions"
		lead="The current platform conditions and product disclosures. The 18 sections below remain part of the current policy alongside any administrator-published policy text."
		updated={publishedAt||'Current application version'}
		importantNote=""
		sections={sections}
	/>;
}
