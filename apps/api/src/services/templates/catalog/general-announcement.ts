import type { CatalogTemplate } from "./types.js";

export const generalAnnouncement: CatalogTemplate = {
  slug: "general-announcement",
  name: "General announcement",
  description: "Free-form broadcast from a chairperson: headline, message body and an optional call to action.",
  subject: "{{headline}}",
  preheader: "{{headline}}",
  requiredVariables: ["headline", "message"],
  sampleData: {
    headline: "ECX 7.0 webinar this Saturday",
    message:
      "Join us this Saturday for a live session on breaking into engineering careers.\n\nBring your questions: there will be a 20-minute Q&A at the end.",
    cta_label: "Register for the webinar",
    cta_url: "https://ecx.com.ng/webinar",
    sender_signature: "Engineering Career Expo Chairperson",
  },
  bodyMjml: `
      <mj-section>
        <mj-column>
          <mj-text font-size="20px" font-weight="bold" padding-top="16px">{{headline}}</mj-text>
          <mj-text>Hi {{default first_name "there"}},</mj-text>
          <mj-text>{{nl2br message}}</mj-text>
          <mj-raw>{{#if cta_url}}</mj-raw>
          <mj-button href="{{cta_url}}">{{default cta_label "Learn more"}}</mj-button>
          <mj-raw>{{/if}}</mj-raw>
          <mj-text>Best regards,<br />{{default sender_signature "The ECX 7.0 Team"}}</mj-text>
        </mj-column>
      </mj-section>`,
};
