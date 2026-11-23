import type { CatalogTemplate } from "./types.js";

export const applicationReceipt: CatalogTemplate = {
  slug: "application-receipt",
  name: "Application receipt",
  description: "Confirms that an applicant's submission was received and explains what happens next.",
  subject: "We received your ECX 7.0 application, {{default first_name \"there\"}}",
  preheader: "Your application is in. Here is what happens next.",
  requiredVariables: [],
  sampleData: {
    application_id: "ECX7-DEV-0142",
    submitted_at: "2026-11-20T14:05:00+01:00",
    next_steps_date: "2026-11-30",
  },
  bodyMjml: `
      <mj-section>
        <mj-column>
          <mj-text font-size="20px" font-weight="bold" padding-top="16px">Application received</mj-text>
          <mj-text>Hi {{default first_name "there"}},</mj-text>
          <mj-text>
            Thank you for applying to the Engineering Career Expo 7.0{{#if track_name}} for the <strong>{{track_name}}</strong> track{{/if}}.
            Your application has been received and is now with the review team.
          </mj-text>
          <mj-text>
            {{#if application_id}}<strong>Application ID:</strong> {{application_id}}<br />{{/if}}
            {{#if submitted_at}}<strong>Submitted:</strong> {{formatDate submitted_at "datetime"}}<br />{{/if}}
          </mj-text>
          <mj-text>
            {{#if next_steps_date}}We expect to contact shortlisted applicants by <strong>{{formatDate next_steps_date "long"}}</strong>.{{else}}We will contact shortlisted applicants by email once reviews are complete.{{/if}}
            Please keep an eye on your inbox, including the spam folder.
          </mj-text>
          <mj-text>Best regards,<br />The ECX 7.0 Team</mj-text>
        </mj-column>
      </mj-section>`,
};
