import type { CatalogTemplate } from "./types.js";

export const interviewInvitation: CatalogTemplate = {
  slug: "interview-invitation",
  name: "Interview invitation",
  description: "Invites a shortlisted applicant to an interview, with the date and time in WAT and the meeting link.",
  subject: "Your ECX 7.0 interview{{#if track_name}} ({{track_name}}){{/if}}: {{formatDate interview_at \"short\"}}",
  preheader: "You have been shortlisted. Your interview details are inside.",
  requiredVariables: ["interview_at", "meet_url"],
  sampleData: {
    interview_at: "2026-11-27T14:30:00+01:00",
    interview_duration_minutes: 20,
    meet_url: "https://meet.google.com/abc-defg-hij",
    interviewer_name: "Divine Owai",
    notes: "Please have a recent project ready to walk us through.",
  },
  bodyMjml: `
      <mj-section>
        <mj-column>
          <mj-text font-size="20px" font-weight="bold" padding-top="16px">You've been shortlisted</mj-text>
          <mj-text>Hi {{default first_name "there"}},</mj-text>
          <mj-text>
            Congratulations! Following a review of your application{{#if track_name}} to the <strong>{{track_name}}</strong> track{{/if}},
            we would like to invite you to an interview.
          </mj-text>
          <mj-text background-color="#f3f4f6" padding="16px 24px">
            <strong>Date:</strong> {{formatDate interview_at "long"}}<br />
            <strong>Time:</strong> {{formatDate interview_at "time"}}<br />
            {{#if interview_duration_minutes}}<strong>Duration:</strong> about {{interview_duration_minutes}} minutes<br />{{/if}}
            {{#if interviewer_name}}<strong>Interviewer:</strong> {{interviewer_name}}<br />{{/if}}
          </mj-text>
          <mj-button href="{{meet_url}}">Join the interview</mj-button>
          <mj-text font-size="13px" color="#6b7280">If the button does not work, copy this link into your browser: {{meet_url}}</mj-text>
          <mj-text>{{#if notes}}{{nl2br notes}}{{/if}}</mj-text>
          <mj-text>
            Please join a few minutes early from a quiet place with a stable connection.
            If you cannot make this time, reply to this email as soon as possible.
          </mj-text>
          <mj-text>Best regards,<br />The ECX 7.0 Team</mj-text>
        </mj-column>
      </mj-section>`,
};
