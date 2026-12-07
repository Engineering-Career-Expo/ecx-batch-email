import type { CatalogTemplate } from "./types.js";

export const admissionOffer: CatalogTemplate = {
  slug: "admission-offer",
  name: "Admission offer",
  description: "Official congratulatory acceptance, with the response deadline and onboarding details.",
  subject: "Congratulations, {{default first_name \"there\"}}! Your ECX 7.0 offer",
  preheader: "You have been selected for ECX 7.0.",
  requiredVariables: ["accept_url"],
  sampleData: {
    accept_url: "https://ecx.com.ng/accept?ref=sample",
    response_deadline: "2026-12-05T23:59:00+01:00",
    onboarding_date: "2026-12-10T10:00:00+01:00",
    onboarding_venue: "Faculty of Engineering Auditorium, UNILAG",
  },
  bodyMjml: `
      <mj-section>
        <mj-column>
          <mj-text font-size="20px" font-weight="bold" padding-top="16px">Welcome to ECX 7.0</mj-text>
          <mj-text>Dear {{default first_name "there"}},</mj-text>
          <mj-text>
            We are delighted to offer you a place in the Engineering Career Expo 7.0{{#if track_name}} on the <strong>{{track_name}}</strong> track{{/if}}.
            Your application stood out, and we are excited to have you with us.
          </mj-text>
          <mj-text>
            {{#if response_deadline}}Please confirm your place by <strong>{{formatDate response_deadline "datetime"}}</strong>. Unconfirmed places may be offered to other applicants after this date.{{else}}Please confirm your place as soon as you can.{{/if}}
          </mj-text>
          <mj-button href="{{accept_url}}">Accept your place</mj-button>
          <mj-text>
            {{#if onboarding_date}}<strong>Onboarding:</strong> {{formatDate onboarding_date "datetime"}}<br />{{/if}}
            {{#if onboarding_venue}}<strong>Venue:</strong> {{onboarding_venue}}<br />{{/if}}
          </mj-text>
          <mj-text>Congratulations once again. We look forward to meeting you.</mj-text>
          <mj-text>Warm regards,<br />The ECX 7.0 Team</mj-text>
        </mj-column>
      </mj-section>`,
};
