import type { CatalogTemplate } from "./types.js";

export const rejectionEncouragement: CatalogTemplate = {
  slug: "rejection-encouragement",
  name: "Rejection with encouragement",
  description: "A respectful decline that thanks the applicant and invites them into the wider ECX community.",
  subject: "Your ECX 7.0 application",
  preheader: "An update on your application, and how to stay involved.",
  requiredVariables: [],
  sampleData: {
    community_url: "https://chat.whatsapp.com/sample-invite",
    events_url: "https://ecx.com.ng/events",
  },
  bodyMjml: `
      <mj-section>
        <mj-column>
          <mj-text>Dear {{default first_name "there"}},</mj-text>
          <mj-text>
            Thank you for applying to the Engineering Career Expo 7.0{{#if track_name}} ({{track_name}} track){{/if}}, and for the time you put into your application.
          </mj-text>
          <mj-text>
            We received far more strong applications than we have places for. After careful review, we are unable to offer you a place in this edition.
            This was a difficult decision, and it is not a judgement of your potential.
          </mj-text>
          <mj-text>
            We would love for you to stay involved. The expo's talks, workshops and resources are open to the whole community, and many past applicants have joined a later edition.
          </mj-text>
          <mj-raw>{{#if community_url}}</mj-raw>
          <mj-button href="{{community_url}}">Join the ECX community</mj-button>
          <mj-raw>{{/if}}</mj-raw>
          <mj-text>{{#if events_url}}See upcoming open events at <a href="{{events_url}}">{{events_url}}</a>.{{/if}}</mj-text>
          <mj-text>We wish you every success and hope to see you around.<br /><br />Kind regards,<br />The ECX 7.0 Team</mj-text>
        </mj-column>
      </mj-section>`,
};
