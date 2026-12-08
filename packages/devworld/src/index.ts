/**
 * @opentruffle/devworld — a synthetic "demo world" for dev and e2e (§3.1, §7.3): a fictional
 * persona with months of email, Slack, calendar, images and documents, memories, side
 * conversations, Home cards and the evenings two past dreams learned from, generated
 * deterministically from a seed.
 *
 *   const world = generateDevworld({ seed: 1, now: Date.now(), days: 90 });
 *   await seedDevworld(world, target); // target: the box's modules behind shared interfaces
 *
 * `devworldScenarios()` adds the persona's scripted answers to mock-llm; `devworldTools()` is the
 * outside world her cards act on (the coffee shop behind "Order it"); `devworldApps()` are the
 * apps installed on her box (the old weather app, table reservations).
 */

export {
  DEVWORLD_APP_IDS,
  type DevworldAppsOptions,
  devworldApps,
  OLD_WEATHER_BUNDLE_ID,
  RESY_BUNDLE_ID,
  type TableBooking,
} from './apps.js';
export {
  type Address,
  type CalendarEvent,
  type ChatMessage,
  CORRECTION_PAIRS,
  chatItem,
  DEFAULT_DREAM_NIGHTS,
  DEFAULT_EVENING_DAYS,
  type Devworld,
  type DevworldOptions,
  EVENING_EXCHANGES,
  EVENING_QUESTIONS,
  eventItem,
  generateDevworld,
  type MailMessage,
  mailItem,
  type SeedConversation,
  type SeedDream,
  type SeedEvening,
  type SeedExchange,
  type SeedMemory,
} from './generate.js';
export { encodePng, MEDIA, mediaByKey, type SeedMedia } from './media.js';
export {
  PEOPLE,
  PERSONA,
  type Person,
  type Persona,
  type PersonKey,
  PLACES,
  type Place,
  PROJECTS,
  type Project,
  type ProjectKey,
  type Relation,
  SCRIPT,
} from './persona.js';
export { createRng, hash32, type Rng } from './rng.js';
export {
  BRIEFING_DAYS,
  briefingText,
  type DevworldScenario,
  devworldScenarios,
  LABEL_FOR_PROJECT,
  literalRegex,
  MAP_LABELS,
  PROJECT_LABELS,
} from './scenarios.js';
export {
  type DevworldAttachmentPort,
  type DevworldMemoryPort,
  type DevworldTarget,
  type SeedOptions,
  type SeedReport,
  type SeedStep,
  seedDevworld,
  seedPlan,
} from './seed.js';
export {
  addDays,
  DAY,
  HOUR,
  humanRange,
  isoDate,
  type LocalDate,
  localDate,
  MINUTE,
  rfc2822,
  zonedTime,
  zoneOffset,
} from './time.js';
export { type CoffeeOrder, type DevworldToolsOptions, devworldTools } from './tools.js';
