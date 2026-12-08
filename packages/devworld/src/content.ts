/**
 * Text templates for the devworld streams. Each template is a function of a small context so the
 * generator can vary names, numbers and days while keeping every message plausible.
 */
import { PLACES } from './persona.js';

export interface SlackTemplate {
  author: 'priya' | 'leo' | 'june' | 'me';
  text: string;
}

/** Atlas threads in #atlas: an opener and two or three replies. */
export const ATLAS_THREADS: readonly (readonly SlackTemplate[])[] = [
  [
    { author: 'leo', text: 'Pushed the new Atlas onboarding flow to the prototype. Step 3 still feels long.' },
    { author: 'me', text: 'Agreed. I will try collapsing the workspace and invite steps into one screen in Figma.' },
    { author: 'june', text: 'If we merge them, the usability test script needs a new task 2. I can update it.' },
  ],
  [
    { author: 'priya', text: 'Reminder: Atlas design review is Thursday at 3. Bring the empty states.' },
    { author: 'me', text: 'I will have the empty states and the error copy ready by Wednesday night.' },
  ],
  [
    { author: 'june', text: 'Usability test recap: 4 of 6 people missed the skip link on the Atlas welcome screen.' },
    { author: 'leo', text: 'Could we make skip a secondary button instead of a text link?' },
    { author: 'me', text: 'Yes. I will mock both and we can compare them in the design review.' },
  ],
  [
    { author: 'leo', text: 'The Figma library has two different blues for primary buttons. Which one wins for Atlas?' },
    { author: 'me', text: 'Ink 600. The lighter one fails contrast on the onboarding cards.' },
    { author: 'priya', text: 'Please write that down in the Atlas decisions doc so we stop asking.' },
  ],
  [
    {
      author: 'priya',
      text: 'Leadership wants an Atlas demo at the end of the month. Can the prototype run end to end?',
    },
    { author: 'leo', text: 'Everything except the billing step. I can stub it.' },
    { author: 'me', text: 'I will record a walkthrough of the onboarding flow as a backup.' },
  ],
  [
    { author: 'june', text: 'Recruited 5 more participants for next week’s Atlas usability test.' },
    { author: 'me', text: 'Great. Let’s focus the script on the invite step this time.' },
  ],
  [
    { author: 'leo', text: 'Atlas prototype is slow on the old iPad. Is it the illustrations?' },
    { author: 'me', text: 'Probably. I will export them as SVG instead of PNG.' },
    { author: 'leo', text: 'That fixed it, thanks.' },
  ],
  [
    { author: 'priya', text: 'Nice work on the Atlas review today. The merged invite step tested well.' },
    { author: 'me', text: 'Thanks! Next up is the settings page.' },
  ],
];

export interface MailTemplate {
  subject: string;
  body: string;
}

export const ATLAS_STATUS: readonly MailTemplate[] = [
  {
    subject: 'Atlas status: week {{week}}',
    body: 'Hi team,\n\nAtlas is on track. This week we shipped the new onboarding flow to the prototype and ran {{n}} usability test sessions. Next week: invite step and empty states.\n\nPriya',
  },
  {
    subject: 'Atlas status: week {{week}}',
    body: 'Hi all,\n\nQuick Atlas update: design review moved to Thursday, Figma library cleanup is done, and the demo is still planned for the end of the month. {{n}} open questions in the decisions doc.\n\nPriya',
  },
  {
    subject: 'Atlas status: week {{week}}',
    body: 'Team,\n\nThe Atlas prototype now runs end to end except billing. Usability test findings are in the research folder ({{n}} sessions). Please review before Thursday.\n\nPriya',
  },
];

export const TRAINING_PLANS: readonly MailTemplate[] = [
  {
    subject: 'Week {{week}} training plan',
    body: 'Hi Maya,\n\nThis week: Tuesday tempo run (4 miles), Thursday easy 3 miles, Saturday long run {{miles}} miles in Prospect Park. Keep the long run conversational.\n\nDana',
  },
  {
    subject: 'Week {{week}} training plan',
    body: 'Maya,\n\nGood work on Saturday. This week: intervals on Tuesday (6 x 800m), recovery run Thursday, long run {{miles}} miles on Saturday. Brooklyn Half is getting close!\n\nDana',
  },
];

export const COFFEE_RECEIPT: MailTemplate = {
  subject: 'Your Devoción receipt',
  body: `Thanks for your order at ${PLACES.devocion.name} (${PLACES.devocion.address}).\n\n1 x Oat flat white   $5.75\n{{extra}}Total: {{total}}\n\nOrder ahead in the app to skip the line.`,
};

export const COFFEE_EXTRAS: readonly { line: string; price: number }[] = [
  { line: '', price: 0 },
  { line: '1 x Almond croissant   $4.50\n', price: 4.5 },
  { line: '1 x Cardamom bun   $4.25\n', price: 4.25 },
];

/** Fill `{{name}}` placeholders. */
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (k in vars ? String(vars[k]) : `{{${k}}}`));
}
