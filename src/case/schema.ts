// Схема файлов сценария: case.yaml (выдаётся игрокам и ИИ) и solution.yaml (только сервер).
// Формат описан в МЕХАНИКА.md, раздел 6.6; расширения формата — в ЯДРО.md.
import * as z from 'zod/v4';

export const CASE_ROLES = ['investigator', 'forensic_med', 'forensic', 'operative', 'analyst', 'profiler'] as const;
export type CaseRole = (typeof CASE_ROLES)[number];
export const QUESTIONS = ['who', 'how', 'when', 'why', 'mole'] as const;
export type Question = (typeof QUESTIONS)[number];

const Id = z.string().min(1);
const Ids = z.array(Id);
const RoleName = z.enum(CASE_ROLES);

export interface Trigger {
  shown?: string[];
  shown_any?: string[];
  shown_all?: string[];
  shown_verdict?: string;
  min_day?: number;
  any_of?: Trigger[];
}
export const TriggerSchema: z.ZodType<Trigger> = z.lazy(() =>
  z.looseObject({
    shown: Ids.optional(),
    shown_any: Ids.optional(),
    shown_all: Ids.optional(),
    shown_verdict: Id.optional(),
    min_day: z.number().int().optional(),
    any_of: z.array(TriggerSchema).optional(),
  }),
);

export const ConditionSchema = z.looseObject({
  found: Ids.optional(),
  found_any: Ids.optional(),
  min_day: z.number().int().optional(),
  confession: Id.optional(),
});
export type Condition = z.infer<typeof ConditionSchema>;

export const ReleaseSchema = z
  .looseObject({
    day: z.number().int().min(1).optional(),
    on_request: Id.optional(),
    option: z.string().optional(),
    to: z.union([RoleName, z.literal('group')]),
    version: z.enum(['full', 'fragment']).default('full'),
    part: z.string().optional(),
    file: z.string().optional(),
    only_players: z.union([z.number().int(), z.array(z.number().int())]).optional(),
  })
  .refine((r) => r.day !== undefined || r.on_request !== undefined, { message: 'у выдачи нужен day или on_request' });
export type Release = z.infer<typeof ReleaseSchema>;

export const EvidenceSchema = z.looseObject({
  id: Id,
  title: z.string(),
  kind: z.string(),
  owner_role: RoleName,
  file: z.string().optional(),
  images: z.array(z.string()).optional(),
  text: z.string(),
  release: z.array(ReleaseSchema).min(1),
  or_by_request: Id.optional(),
  sensitive: z.boolean().default(false),
  dynamic: z.boolean().optional(),
  auth_verdict: z.string().optional(),
  auth_note: z.string().optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

const OptionList = z.array(z.looseObject({ target: z.string(), gives: Id }));
const OptionChoose = z.looseObject({ choose_up_to: z.number().int().min(1), targets: z.array(z.string()).min(1) });

export const RequestSchema = z.looseObject({
  id: Id,
  title: z.string(),
  role: RoleName,
  kind: z.enum(['document', 'expertise', 'search']),
  needs_sanction: z.boolean().optional(),
  available_if: ConditionSchema.default({}),
  delay_days: z.number().int().min(0).default(0),
  gives: z.union([Id, Ids]),
  options: z.union([OptionList, OptionChoose]).optional(),
  earliest_result_day: z.number().int().optional(),
  special: z.boolean().optional(),
  cost: z.number().int().min(0).optional(),
  default_result: z.string().optional(),
});
export type CaseRequest = z.infer<typeof RequestSchema>;

export const CharacterSchema = z.looseObject({
  id: Id,
  name: z.string(),
  photo: z.string().optional(),
  public_role: z.string(),
  from_day: z.number().int().default(1),
  voice: z.string().optional(),
  persona: z.string(),
  knows: z
    .array(
      z.looseObject({
        id: Id,
        text: z.string(),
        from_day: z.number().int().default(1),
        only_if_asked_about: z.array(z.string()).optional(),
        locked: z.boolean().optional(),
      }),
    )
    .default([]),
  lies: z.array(z.looseObject({ id: Id, text: z.string(), until: Id.optional() })).default([]),
  avoid: z.array(z.looseObject({ topic: z.string(), reply: z.string() })).default([]),
  reacts_to_theories: z.array(z.looseObject({ theory: z.string(), reaction: z.string() })).default([]),
  confessions: z
    .array(
      z.looseObject({
        id: Id,
        trigger: TriggerSchema,
        text: z.string(),
        unlocks: Ids.default([]),
        partial: z.boolean().optional(),
        split_into_messages: z.number().int().min(1).optional(),
      }),
    )
    .default([]),
  stonewall: z.string(),
  stonewall_after: z.number().int().min(1).default(3),
  psych_notes: z.array(z.looseObject({ topic: z.string(), note: z.string() })).default([]),
});
export type Character = z.infer<typeof CharacterSchema>;

export const FakeSchema = z.looseObject({
  id: Id,
  looks_like_role: z.union([RoleName, z.literal('any')]),
  file: z.string().optional(),
  text: z.string(),
  flaw: z.string().optional(),
  detected_by: Id.optional(),
  auth_verdict: z.string().optional(),
  available_to: z.array(RoleName).optional(),
  delivered_as: z.string().optional(),
  title: z.string().optional(),
});
export type Fake = z.infer<typeof FakeSchema>;

const OptionItems = z.array(z.looseObject({ id: Id, text: z.string() }));

export const PublicCaseSchema = z.looseObject({
  meta: z.looseObject({
    id: Id,
    title: z.string(),
    version: z.number().int(),
    players: z.array(z.number().int().min(4).max(6)).default([4, 5, 6]),
    days: z.number().int().min(3).default(7),
    sixth_role: z.enum(['analyst', 'profiler']).default('analyst'),
    case_calendar: z.looseObject({ day1: z.string().regex(/^\d{2}\.\d{2}\.\d{4}$/) }).optional(),
    inspired_by: z.string().optional(),
    content_notes: z.string().default(''),
    mole_probability: z.number().min(0).max(1).default(0.8),
  }),
  glossary: z.looseObject({
    people: z.array(z.string()).default([]),
    places: z.array(z.string()).default([]),
    dates: z.array(z.string()).default([]),
    times: z.array(z.string()).default([]),
    objects: z.array(z.string()).default([]),
  }),
  characters: z.array(CharacterSchema).min(1),
  evidence: z.array(EvidenceSchema).min(1),
  requests: z.array(RequestSchema).default([]),
  mole: z
    .looseObject({
      fakes: z.array(FakeSchema).default([]),
      delay_targets: Ids.optional(),
      delay_shifts_release: z.boolean().optional(),
      call_to_boss: z
        .looseObject({
          effect: z.looseObject({ destroy: Id.optional(), if_not_found: z.boolean().optional() }),
          text: z.string(),
        })
        .optional(),
      internal_audit_text: z.looseObject({ with_mole: z.string(), without_mole: z.string() }).optional(),
    })
    .default({ fakes: [] }),
  daily: z
    .array(
      z.looseObject({
        day: z.number().int().min(1),
        group_text: z.string(),
        group_evidence: Ids.optional(),
        voice_intro: z.string().optional(),
        hook: z.string().optional(),
      }),
    )
    .default([]),
  hints: z.looseObject({
    who: z.array(z.string()).default([]),
    how: z.array(z.string()).default([]),
    when: z.array(z.string()).default([]),
    why: z.array(z.string()).default([]),
    mole: z.array(z.string()).default([]),
  }),
  five_player_layout: z
    .record(z.string(), z.array(z.looseObject({ to: RoleName, version: z.enum(['full', 'fragment']) })))
    .optional(),
  report_options: z.looseObject({
    methods: OptionItems,
    motives: OptionItems,
    windows: OptionItems.default([]),
  }),
});
export type PublicCase = z.infer<typeof PublicCaseSchema>;

const Tags = z.looseObject({
  is_key_for: z.array(z.enum(QUESTIONS)).optional(),
  refutes: Ids.optional(),
  supports: Ids.optional(),
  targets: z.union([Id, Ids]).optional(),
});

export const SecretSchema = z.looseObject({
  solution: z.looseObject({
    who: Id,
    how: Id,
    when: z.looseObject({ from: z.string(), to: z.string(), option: Id.optional() }),
    why: Id,
    true_links: z.array(z.tuple([Id, Id])).default([]),
    key_evidence: z.looseObject({ who: Ids.optional(), how: Ids.optional() }).optional(),
  }),
  timeline_truth: z.array(z.looseObject({ time: z.string(), event: z.string() })).default([]),
  reveal: z.array(z.looseObject({ part: z.number().int(), text: z.string(), image: z.string().optional() })).default([]),
  false_versions: z
    .array(
      z.looseObject({
        id: Id,
        text: z.string(),
        supported_by: Ids.default([]),
        refuted_by: z.union([Id, Ids]),
      }),
    )
    .default([]),
  key_questions_evidence: z.partialRecord(z.enum(QUESTIONS), Ids).optional(),
  mole_knows: z
    .looseObject({
      culprit: Id,
      dangerous_evidence: Id.optional(),
      dangerous_day: z.number().int().optional(),
      dangerous_early: z.string().optional(),
    })
    .optional(),
  evidence_tags: z.record(z.string(), Tags).optional(),
});
export type Secret = z.infer<typeof SecretSchema>;
