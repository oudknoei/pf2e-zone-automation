import assert from "node:assert/strict";
import test from "node:test";
import { CHAMPION_REMINDERS_SETTING, registerChampionReactionReminders } from "../scripts/champion-reaction-reminders.js";

const reactionIds = {
  "flash-of-grandeur": "ITWUi1r8Z7EtChkB",
  "retributive-strike": "EAP98XaChJEbgKcK",
  "glimpse-of-redemption": "tuZnRWHixLArvaIf",
  "liberating-step": "IX1VlVCL5sFTptEE",
  "selfish-shield": "enQieRrITuEQZxx2",
  "destructive-vengeance": "r5Uth6yvCoE4tr9z",
  "iron-command": "M8RCbthRhB4bxO9t"
};

function fixture(reaction) {
  const whispers = [];
  const hooks = new Map();
  const gm = { id: "gm", active: true, isGM: true };
  const player = { id: "player", active: true, isGM: false };
  const sharedOwner = { id: "shared-owner", active: true, isGM: false };
  const observer = { id: "observer", active: true, isGM: false };
  const users = Object.assign([gm, player, sharedOwner, observer], { activeGM: gm });
  const scene = { id: "encounter", uuid: "Scene.encounter", tokens: [] };
  scene.tokens.get = (id) => scene.tokens.find((token) => token.id === id);
  const makeToken = (id, alliance, name = id) => {
    const actor = {
      uuid: `Actor.${id}`, id, alliance, conditions: new Set(),
      hasCondition(slug) { return this.conditions.has(slug); },
      isEnemyOf(other) { return other.alliance !== this.alliance; },
      isAllyOf(other) { return other !== this && other.alliance === this.alliance; },
      testUserPermission(user, level) { return level === "OWNER" && this.owners?.has(user.id); },
      itemTypes: { action: [] }, items: new Map()
    };
    const token = { id, uuid: `${scene.uuid}.Token.${id}`, name, actor, auras: new Map() };
    scene.tokens.push(token);

    return token;
  };
  const champion = makeToken("champion", "party", "Alvara");
  const ally = makeToken("ally", "party", "The ally");
  const enemy = makeToken("enemy", "opposition", "<Enemy>");
  const auraOccupants = new Set([ally.uuid, enemy.uuid]);
  const aura = { containsToken: (target) => auraOccupants.has(target.uuid) };
  champion.auras.set("champions-aura", aura);
  champion.actor.itemTypes.action.push({
    slug: null, name: reaction, sourceId: `Compendium.pf2e.actionspf2e.Item.${reactionIds[reaction]}`
  });
  champion.actor.owners = new Set([player.id, sharedOwner.id]);
  player.character = champion.actor;

  let enabled = true;
  globalThis.game = { user: gm, users, scenes: new Map([[scene.id, scene]]),
    settings: { get: (_module, key) => key === CHAMPION_REMINDERS_SETTING && enabled } };
  globalThis.Hooks = { on: (hook, callback) => hooks.set(hook, callback) };
  globalThis.ChatMessage = { create: async (data) => whispers.push(data) };
  registerChampionReactionReminders();

  const emit = (source, target, type = "damage-roll", overrides = {}) => {
    const context = { type, target: target ? { token: target.uuid, actor: target.actor.uuid } : null };
    if (type === "skill-check") Object.assign(context, { options: ["action:grapple"], outcome: "success" });

    hooks.get("createChatMessage")({
      speaker: { scene: scene.id, token: source.id, actor: source.actor.id },
      isDamageRoll: type === "damage-roll", rolls: [{ total: 7 }],
      ...overrides, flags: { pf2e: { context: { ...context, ...overrides.context } } }
    });
  };

  return { emit, whispers, hooks, champion, ally, enemy, player, sharedOwner, aura, auraOccupants, gm,
    disable: () => { enabled = false; } };
}

test("all seven reactions require the right damage recipient and whisper only the assigned player", () => {
  const cases = [
    ["flash-of-grandeur", false], ["retributive-strike", false], ["glimpse-of-redemption", false],
    ["liberating-step", false], ["selfish-shield", true], ["destructive-vengeance", true], ["iron-command", true]
  ];

  for (const [reaction, targetsSelf] of cases) {
    const { emit, whispers, champion, ally, enemy } = fixture(reaction);
    emit(enemy, targetsSelf ? ally : champion);
    emit(ally, targetsSelf ? champion : enemy);
    assert.equal(whispers.length, 0, reaction);
    emit(enemy, targetsSelf ? champion : ally);
    assert.deepEqual(whispers.map((message) => message.whisper), [["player"]], reaction);
    assert.equal(whispers[0].author, "player");
    assert.ok(whispers[0].content.includes(reaction));
    assert.ok(whispers[0].content.includes("&lt;Enemy&gt;"));
  }
});

test("reminders require an active aura, consciousness, the live aura boundary and the elected GM", () => {
  const { emit, whispers, champion, ally, enemy, player, aura, auraOccupants, gm, disable } = fixture("retributive-strike");
  champion.auras.clear();
  emit(enemy, ally);
  champion.auras.set("champions-aura", aura);
  champion.actor.conditions.add("unconscious");
  emit(enemy, ally);
  champion.actor.conditions.clear();
  auraOccupants.delete(enemy.uuid);
  emit(enemy, ally);
  auraOccupants.add(enemy.uuid);
  auraOccupants.delete(ally.uuid);
  emit(enemy, ally);
  auraOccupants.add(ally.uuid);
  game.users.activeGM = player;
  emit(enemy, ally);
  game.users.activeGM = gm;
  disable();
  emit(enemy, ally);
  assert.equal(whispers.length, 0);
});

test("Liberating Step recognizes a successful Grapple and an attributed restraint", () => {
  const { emit, whispers, hooks, ally, enemy } = fixture("liberating-step");
  emit(enemy, ally, "skill-check", { context: { outcome: "failure" } });
  emit(enemy, ally, "skill-check", { context: { options: ["action:trip"] } });
  assert.equal(whispers.length, 0);
  emit(enemy, ally, "skill-check");
  emit(enemy, ally, "skill-check", { context: { outcome: "criticalSuccess" } });
  const restraint = { type: "condition", slug: "restrained", active: true, actor: ally.actor };
  hooks.get("createItem")(restraint);
  assert.equal(whispers.length, 2);
  const origin = { token: enemy.uuid, actor: enemy.actor.uuid };
  hooks.get("createItem")({ ...restraint, system: { context: { origin } } });
  assert.equal(whispers.length, 3);
  hooks.get("createItem")({ ...restraint, system: { context: { origin: { ...origin, rollOptions: ["action:grapple"] } } } });
  assert.equal(whispers.length, 3);
  const justice = fixture("retributive-strike");
  justice.emit(justice.enemy, justice.ally, "skill-check");
  assert.equal(justice.whispers.length, 0);
});

test("healing, untargeted rolls and cross-scene targets do not trigger, and secret rolls omit names", () => {
  const { emit, whispers, ally, enemy } = fixture("retributive-strike");
  emit(enemy, ally, "damage-roll", { rolls: [{ total: 5, kinds: new Set(["healing"]) }] });
  emit(enemy, null);
  emit(enemy, ally, "damage-roll", { context: { target: { token: "Scene.other.Token.ally" } } });
  assert.equal(whispers.length, 0);
  emit(enemy, ally, "damage-roll", { whisper: ["gm"], blind: true });
  assert.equal(whispers.length, 1);
  assert.doesNotMatch(whispers[0].content, /&lt;Enemy&gt;|The ally/);
  assert.match(whispers[0].content, /An enemy rolled damage against an ally/);
});
