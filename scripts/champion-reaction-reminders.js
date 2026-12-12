import { escapeHtml } from "./utils.js";

const MODULE_ID = "pf2e-zone-automation";
const AURA_SLUG = "champions-aura";
export const CHAMPION_REMINDERS_SETTING = "championReactionReminders";

const REACTIONS = new Map([
  ["ITWUi1r8Z7EtChkB", "ally"], // Flash of Grandeur
  ["EAP98XaChJEbgKcK", "ally"], // Retributive Strike
  ["tuZnRWHixLArvaIf", "ally"], // Glimpse of Redemption
  ["IX1VlVCL5sFTptEE", "liberation"], // Liberating Step
  ["enQieRrITuEQZxx2", "self"], // Selfish Shield
  ["r5Uth6yvCoE4tr9z", "self"], // Destructive Vengeance
  ["M8RCbthRhB4bxO9t", "self"] // Iron Command
]);

const GRAPPLE_OUTCOMES = new Map([["success", "grab"], ["criticalSuccess", "restrain"]]);
const REACTION_CONDITIONS = new Map([["grabbed", "grab"], ["restrained", "restrain"]]);
const EVENT_TEXT = { damage: "rolled damage against", grab: "grabbed", restrain: "restrained" };

/** Checks on every event so the GM can change the setting without a reload. */
function remindersEnabled() {
  return game.user?.isGM && game.users.activeGM?.id === game.user.id
    && game.settings.get(MODULE_ID, CHAMPION_REMINDERS_SETTING);
}

/** Resolves an explicit token, or an explicit actor with exactly one token on this scene. */
function resolveEventToken(scene, reference) {
  if (!reference || !scene) return null;

  const { token, actor } = reference;
  if (typeof token === "string" && token) {
    const id = token.startsWith(`${scene.uuid}.Token.`) ? token.split(".").at(-1) : token;
    const document = scene.tokens.get(id);

    return document?.actor && (!actor || document.actor.uuid === actor || document.actor.id === actor)
      ? document : null;
  }

  if (!actor) return null;

  const matches = scene.tokens.filter((entry) => entry.actor?.uuid === actor || entry.actor?.id === actor);

  return matches.length === 1 ? matches[0] : null;
}

/** Reads PF2e's structured damage and Grapple results without guessing targets from selection or chat text. */
function chatEvent(message) {
  const context = message.flags?.pf2e?.context;
  const scene = game.scenes.get(message.speaker?.scene);
  if (!context?.target || !scene) return null;

  const roll = message.rolls?.[0];
  const isDamage = context.type === "damage-roll" && message.isDamageRoll
    && roll?.total > 0 && (roll.kinds?.has("damage") ?? true);
  const isGrapple = context.type === "skill-check" && context.options?.includes("action:grapple");
  const kind = isDamage ? "damage" : isGrapple ? GRAPPLE_OUTCOMES.get(context.outcome) : null;
  if (!kind) return null;

  const source = resolveEventToken(scene, {
    token: message.speaker.token ?? context.origin?.token ?? context.token,
    actor: context.origin?.actor ?? message.speaker.actor ?? context.actor
  });
  const target = resolveEventToken(scene, context.target);

  return source && target ? { scene, source, target, kind, message } : null;
}

/** Recognizes a new restraint when an effect records which enemy applied it. */
function conditionEvent(item) {
  const kind = item.type === "condition" ? REACTION_CONDITIONS.get(item.slug) : null;
  if (!kind || !item.active || !item.actor) return null;

  const actor = item.actor;
  const parentId = item.system?.references?.parent?.id ?? item.flags?.pf2e?.grantedBy?.id;
  const granter = parentId ? actor.items.get(parentId) : null;
  const context = item.system?.context ?? granter?.system?.context;
  const origin = context?.origin;
  if (!origin?.token || origin.rollOptions?.includes("action:grapple")) return null;

  const sceneId = /^Scene\.([^.]+)\.Token\.[^.]+$/.exec(origin.token)?.[1];
  const scene = game.scenes.get(sceneId);
  if (!scene) return null;

  const source = resolveEventToken(scene, origin);
  const target = resolveEventToken(scene, { token: context.target?.token ?? actor.token?.uuid, actor: actor.uuid });

  return source && target ? { scene, source, target, kind } : null;
}

/** Validates the live native aura and then checks the trigger for the reaction granted on the sheet. */
function matchingReaction(champion, event) {
  const { source, target, kind } = event;
  const actor = champion.actor;
  const aura = champion.auras?.get(AURA_SLUG);
  if (!actor || !aura || actor.isDead || actor.hasCondition("unconscious") || actor.hasCondition("paralyzed"))
    return null;
  if (!actor.isEnemyOf(source.actor) || !aura.containsToken(source)) return null;

  const relation = champion.uuid === target.uuid ? "self"
    : actor.uuid !== target.actor.uuid && actor.isAllyOf(target.actor) && aura.containsToken(target) ? "ally"
      : null;
  if (!relation) return null;

  return actor.itemTypes.action.find((item) => {
    // PF2e's original reaction items lack explicit slugs. Use their stable compendium IDs.
    const id = /^Compendium\.pf2e\.actionspf2e\.Item\.([^.]+)$/.exec(item.sourceId ?? "")?.[1];
    const rule = REACTIONS.get(id);

    return rule === "liberation" ? relation === "ally" : rule === relation && kind === "damage";
  }) ?? null;
}

/** Prefers an assigned player and otherwise uses the active non-GM owners of the Champion. */
function reactionRecipients(actor) {
  const owners = game.users.filter((user) => !user.isGM && actor.testUserPermission(user, "OWNER"));
  const assigned = owners.filter((user) => user.character?.uuid === actor.uuid);

  return (assigned.length ? assigned : owners).filter((user) => user.active);
}

/** Hides names from the original roll when the recipient could not see it. */
function reactionContent(champion, reaction, event, user) {
  const { message, source, target, kind } = event;
  const canReadRoll = !message || (!message.blind
    && (!message.whisper?.length || message.whisper.includes(user.id) || message.author?.id === user.id));
  const sourceName = canReadRoll && !source.hidden ? source.name : "An enemy";
  const targetName = target.uuid === champion.uuid ? "you"
    : canReadRoll && !target.hidden ? target.name : "an ally";

  return `<p><strong>${escapeHtml(champion.name)} — ${escapeHtml(reaction.name)}</strong> may trigger. ${escapeHtml(sourceName)} ${EVENT_TEXT[kind]} ${escapeHtml(targetName)}.</p>`;
}

/** Sends each eligible Champion's controller one whisper per structured event. */
async function postReactionReminders(event) {
  if (!event) return;

  const notified = new Set();
  const reminders = [];

  for (const champion of event.scene.tokens) {
    const reaction = matchingReaction(champion, event);
    if (!reaction || notified.has(champion.actor.uuid)) continue;

    notified.add(champion.actor.uuid);
    for (const user of reactionRecipients(champion.actor)) {
      reminders.push(ChatMessage.create({
        author: user.id,
        whisper: [user.id],
        content: reactionContent(champion, reaction, event, user)
      }));
    }
  }

  const results = await Promise.allSettled(reminders);
  for (const result of results) {
    if (result.status === "rejected") console.error("PF2e Zone Champion reaction whisper failed", result.reason);
  }
}

/** Handles live Foundry events once on the active GM client. */
export function registerChampionReactionReminders() {
  Hooks.on("createChatMessage", (message) => {
    if (remindersEnabled()) {
      void postReactionReminders(chatEvent(message))
        .catch((error) => console.error("PF2e Zone Champion reaction chat hook failed", error));
    }
  });
  Hooks.on("createItem", (item) => {
    if (remindersEnabled()) {
      void postReactionReminders(conditionEvent(item))
        .catch((error) => console.error("PF2e Zone Champion reaction condition hook failed", error));
    }
  });
}
