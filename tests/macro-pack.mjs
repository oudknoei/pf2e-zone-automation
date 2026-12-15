import assert from "node:assert/strict";
import { cpSync, readFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { compiledPackRecords } from "./compiled-pack-records.mjs";
import { recognizeSpell, registerRecognizeSpellChat } from "../scripts/recognize-spell.js";
import { doIKnowSomething, registerRecallKnowledgeChat } from "../scripts/recall-knowledge.js";
import { openDefensiveAdvance } from "../scripts/defensive-advance.js";

const root = resolve(import.meta.dirname, "..");
const expectedMacros = new Map([
  [
    "pzaOpenBuilder01",
    {
      name: "Open PF2e Zone Builder",
      image: "modules/pf2e-zone-automation/assets/macros/pf2e-zone-builder.webp",
      api: "openBuilder"
    }
  ],
  [
    "pzaShieldTaunt01",
    {
      name: "Shielding Taunt",
      image: "modules/pf2e-zone-automation/assets/macros/shielding-taunt.webp",
      api: "openShieldingTaunt"
    }
  ],
  [
    "pzaHeroPoints001",
    {
      name: "Set Hero Points",
      image: "modules/pf2e-zone-automation/assets/macros/SetHeroPoints.webp",
      api: "promptSetHeroPoints"
    }
  ],
  ["pzaSessionNote01", {
    name: "Session Notes",
    image: "icons/svg/book.svg",
    api: "openSessionNotes",
    ownership: 0
  }],
  ["pzaQuickNote0001", {
    name: "Quick Note",
    image: "icons/svg/scroll.svg",
    api: "openQuickNote",
    ownership: 0
  }],
  ["pzaAdvanceTime01", {
    name: "Advance Time",
    image: "icons/svg/clockwork.svg",
    api: "promptAdvanceSessionTime",
    ownership: 0
  }],
  ["pzaRecognSpell01", {
    name: "Recognize Spell",
    image: "modules/pf2e-zone-automation/assets/macros/recognize-spell.webp",
    api: "recognizeSpell",
    ownership: 0
  }],
  ["pzaDoIKnowThing1", {
    name: "Do I know something?",
    image: "modules/pf2e-zone-automation/assets/macros/do-i-know-something.png",
    api: "doIKnowSomething"
  }],
  ["pzaUserPerms0001", {
    name: "Configure Role Permissions",
    image: "icons/sundries/misc/lock-steel-blue.webp",
    ownership: 0
  }],
  ["pzaDefAdvance001", {
    name: "Defensive Advance",
    image: "icons/skills/melee/sword-shield-stylized-white.webp",
    api: "openDefensiveAdvance"
  }]
]);

test("Recognize Spell handles PC and NPC skills and changes rarity without rolling again", async () => {
  const statistics = {
    arcana: { label: "Arcana", rank: 1, withRollOptions: () => ({ check: { mod: 14 } }) },
    nature: { label: "Nature", rank: 3, withRollOptions: () => ({ check: { mod: 27 } }) },
    occultism: { label: "Occultism", rank: 0 },
    religion: { label: "Religion", rank: 1, withRollOptions: () => ({ check: { mod: -3 } }) }
  };
  const actor = { type: "character", name: "Celina", skills: statistics };
  let rolls = 0;
  let renderChat;
  globalThis.Hooks = {
    on(event, callback) {
      assert.equal(event, "renderChatMessageHTML");
      renderChat = callback;
    }
  };
  globalThis.game = { user: { isGM: true }, pf2e: { settings: { variants: { pwol: { enabled: false } } } } };
  globalThis.canvas = { tokens: { controlled: [{ document: { actor } }] } };
  globalThis.Roll = class {
    constructor(formula) {
      assert.equal(formula, "1d20");
    }

    async evaluate() {
      rolls += 1;
      return { total: 11 };
    }
  };
  globalThis.ChatMessage = {
    getWhisperRecipients: () => [{ id: "gm" }],
    getSpeaker: () => ({}),
    create: async (data) => data
  };
  const effectUuid = "Compendium.pf2e-zone-automation.zone-effects.Item.pzaRecognCrit001";
  const effectLabel = "Effect: Critical Success";
  globalThis.foundry = { applications: { ux: { TextEditor: { implementation: {
    async enrichHTML(text) {
      assert.equal(text, `@UUID[${effectUuid}]{${effectLabel}}`);
      return `<a class="content-link" draggable="true" data-uuid="${effectUuid}">${effectLabel}</a>`;
    }
  } } } } };

  registerRecognizeSpellChat();
  const message = await recognizeSpell();
  assert.deepEqual(message.whisper, ["gm"]);

  const { document } = new JSDOM(message.content).window;
  const effectLink = document.querySelector("a.content-link[draggable='true']");
  assert.equal(effectLink.dataset.uuid, effectUuid);
  assert.equal(effectLink.textContent, effectLabel);
  assert.match(document.body.textContent, /\+1 circumstance bonus to AC or your saving throw/);
  assert.match(document.body.textContent, /Automatic Success \(Common only\).*rank 2 if trained, 4 if expert, 6 if master, and 10 if legendary/);
  assert.match(document.body.textContent, /upgrade failure and critical failure to success/);
  assert.equal(document.querySelector("table"), null);
  const [common, uncommon, rare] = document.querySelectorAll("button");
  const totals = document.querySelector(".pza-spell-totals");
  const dcs = document.querySelector(".pza-spell-rank-dcs");
  const skillTotals = ["Arcana (Trained): 25", "Nature (Master): 38", "Religion (Trained): 8"];
  assert.deepEqual([...totals.children].map((line) => line.textContent), skillTotals);
  const commonDcs = [15, 18, 20, 23, 26, 28, 31, 34, 36, 39];
  const assertDcs = (adjustment) => {
    assert.deepEqual([...dcs.children].map((line) => line.textContent),
      commonDcs.map((dc, index) => `Rank ${index + 1}: DC ${dc + adjustment}`));
  };
  assertDcs(0);

  renderChat(message, document.body);
  uncommon.click();
  assert.equal(uncommon.getAttribute("aria-pressed"), "true");
  assertDcs(2);
  rare.click();
  assert.equal(rare.getAttribute("aria-pressed"), "true");
  assert.equal(uncommon.getAttribute("aria-pressed"), "false");
  assertDcs(5);
  assert.deepEqual([...totals.children].map((line) => line.textContent), skillTotals);
  common.click();
  assertDcs(0);
  assert.equal(rolls, 1);

  const legacy = new JSDOM(`<section class="pza-recognize-spell">
    <button data-rarity="Common">Common</button><button data-rarity="Rare">Rare</button>
    <table><tbody></tbody></table></section>`).window.document;
  renderChat(message, legacy.body);
  legacy.querySelector("button[data-rarity='Rare']").click();
  const legacyRows = legacy.querySelector("tbody").rows;
  assert.equal(legacyRows.length, 10);
  assert.equal(legacyRows[0].cells[1].textContent, "20");
  legacy.querySelector("button[data-rarity='Common']").click();
  assert.equal(legacyRows[0].cells[4].title, "Automatic Success");

  const npc = {
    type: "npc",
    name: "NPC Mage",
    skills: {
      arcana: { label: "Arcana", rank: null, proficient: true, withRollOptions: () => ({ check: { mod: 2 } }) },
      religion: { label: "Religion", rank: null, proficient: false }
    }
  };
  canvas.tokens.controlled = [{ document: { actor: npc } }];
  const npcMessage = await recognizeSpell();
  const npcDocument = new JSDOM(npcMessage.content).window.document;
  assert.deepEqual([...npcDocument.querySelectorAll(".pza-spell-totals li")].map((line) => line.textContent),
    ["Arcana (Trained): 13"]);
  assert.equal(rolls, 2);
});

test("Do I know something? keeps rolls secret, spends fortune effects, and uses Assurance when it wins", async () => {
  const createSkill = (label, rank, totalModifier, lore = false, proficiency = 0) => {
    const slug = label.toLowerCase().replaceAll(" ", "-");
    return {
      label, rank, lore, slug,
      check: { domains: ["skill-check", slug], createRollOptions: ({ extraRollOptions }) => new Set(extraRollOptions) },
      withRollOptions: () => ({ check: { totalModifier, modifiers: [
        { label: "Proficiency", type: "proficiency", modifier: proficiency, signedValue: `+${proficiency}`, enabled: true },
        { label: "Ability", type: "ability", signedValue: `+${totalModifier - proficiency}`, enabled: true }
      ] } })
    };
  };
  const scholarly = { id: "scholarly", type: "effect", name: "Spell Effect: Scholarly Recollection" };
  const etude = { id: "etude", type: "effect", name: "Spell Effect: Loremaster\u2019s Etude" };
  const knowTheEnemy = { id: "enemy", type: "effect", name: "Spell Effect: Know the Enemy",
    sourceId: "Compendium.pf2e.spell-effects.Item.ZmoLNdkOWwZgSrti" };
  const items = new Map([[scholarly.id, scholarly]]);
  scholarly.delete = async () => items.delete(scholarly.id);
  etude.delete = async () => items.delete(etude.id);
  knowTheEnemy.delete = async () => items.delete(knowTheEnemy.id);
  const actor = {
    uuid: "Actor.alvara",
    isOfType: (...types) => types.includes("character"),
    isOwner: true,
    skills: { religion: createSkill("Religion", 1, 8, false, 6), arcana: createSkill("Arcana", 0, 2),
      "undead-lore": createSkill("Undead Lore", 1, 6, true, 5) },
    synthetics: { rollTwice: {}, degreeOfSuccessAdjustments: {} },
    get itemTypes() { return { effect: [...items.values()], feat: [] }; },
    items
  };
  const target = { isOfType: (...types) => types.includes("creature"), name: "Skeleton", level: 1, rarity: "common",
    traits: new Set(["undead"]) };
  globalThis.game = {
    user: { isGM: false, character: actor, targets: new Set() },
    settings: { settings: new Map() },
    pf2e: { CheckModifier: class { constructor(_slug, check) { Object.assign(this, check); } } }
  };
  globalThis.canvas = { tokens: { controlled: [] } };
  const formulas = [];
  let firstDie = 4;
  globalThis.Roll = class {
    constructor(formula) {
      this.formula = formula;
      formulas.push(formula);
    }

    async evaluate() {
      const dice = this.formula === "2d20" ? [firstDie, 20] : [firstDie];
      return { dice: [{ results: dice.map((result) => ({ result })) }] };
    }
  };
  globalThis.ChatMessage = {
    getWhisperRecipients: () => [{ id: "gm" }],
    getSpeaker: () => ({}),
    create: async (data) => ({
      ...data,
      async setFlag(moduleId, key, value) { this.flags[moduleId][key] = value; }
    })
  };
  const first = await doIKnowSomething();
  assert.deepEqual(first.whisper, ["gm"]);
  assert.equal(first.blind, true);
  const rows = (message) => [...new JSDOM(message.content).window.document.querySelectorAll(".pza-rk-skill")]
    .map(({ cells }) => [...cells].map((cell) => cell.querySelector("[aria-label]")?.getAttribute("aria-label") ?? cell.textContent.trim()));
  assert.deepEqual(rows(first), [
    ["Arcana", "Untrained", "+2", "6"],
    ["Religion", "Trained", "+8", "28*"],
    ["Undead Lore", "Trained", "+6", "26*"]
  ]);
  assert.equal(items.has(scholarly.id), false);
  assert.doesNotMatch(first.content, /Spend Scholarly Recollection/);

  items.set(etude.id, etude);
  const second = await doIKnowSomething();
  assert.deepEqual(rows(second)[0], ["Arcana", "Untrained", "+2", "22*"]);
  assert.deepEqual(formulas, ["2d20", "2d20"]);
  assert.equal(items.has(etude.id), false);
  assert.doesNotMatch(second.content, /Spend Loremaster/);

  let renderChat;
  globalThis.Hooks = { on: (_event, callback) => { renderChat = callback; } };
  globalThis.fromUuid = async (uuid) => {
    assert.equal(uuid, actor.uuid);
    return actor;
  };
  registerRecallKnowledgeChat();
  items.set(etude.id, etude);
  const legacy = await ChatMessage.create({
    flags: { "pf2e-zone-automation": { recallKnowledgeFortune: { actorUuid: actor.uuid, effectIds: [etude.id] } } },
    content: '<section class="pza-recall-knowledge"><div data-fortune-controls><button data-effect-id="etude">Spend</button></div></section>'
  });
  const document = new JSDOM(legacy.content).window.document;
  const button = document.querySelector("button");
  renderChat(legacy, document.body);
  assert.equal(button.onclick, null);
  game.user.isGM = true;
  renderChat(legacy, document.body);
  await button.onclick();
  assert.equal(items.has(etude.id), false);
  assert.match(document.body.textContent, /Loremaster's Etude spent/);
  const rerendered = new JSDOM(legacy.content).window.document;
  renderChat(legacy, rerendered.body);
  assert.equal(rerendered.querySelector("button"), null);

  items.set(etude.id, etude);
  game.user.targets.add({ actor: target });
  const third = await doIKnowSomething();
  assert.deepEqual(rows(third)[0], ["Religion", "Trained", "28*", "Critical Success", "Critical Success",
    "Critical Success", "Critical Success"]);
  assert.doesNotMatch(third.content, /Arcana/);
  assert.match(third.content, /<caption>Lore DCs<\/caption>/);
  assert.equal(new JSDOM(third.content).window.document.querySelector(".pza-rk-identification thead tr").cells.length, 7);
  assert.equal(items.has(etude.id), false);

  items.set(knowTheEnemy.id, knowTheEnemy);
  const enemy = await doIKnowSomething();
  assert.equal(formulas.at(-1), "2d20");
  assert.match(enemy.content, /Know the Enemy/);
  assert.deepEqual(rows(enemy)[0], rows(third)[0]);
  assert.equal(items.has(knowTheEnemy.id), false);

  items.set(knowTheEnemy.id, knowTheEnemy);
  items.set(etude.id, etude);
  items.set(scholarly.id, scholarly);
  const both = await doIKnowSomething();
  assert.equal(formulas.at(-1), "2d20");
  assert.match(both.content, /Scholarly Recollection/);
  assert.doesNotMatch(both.content, /Loremaster/);
  assert.equal(items.has(scholarly.id), false);
  assert.equal(items.has(etude.id), true);
  assert.equal(items.has(knowTheEnemy.id), true);

  const etudeAndEnemy = await doIKnowSomething();
  assert.match(etudeAndEnemy.content, /Loremaster/);
  assert.equal(items.has(etude.id), false);
  assert.equal(items.has(knowTheEnemy.id), true);

  items.set(etude.id, etude);
  items.set(scholarly.id, scholarly);
  actor.synthetics.rollTwice = { "skill-check": [{ keep: "lower", predicate: { test: () => true } }] };
  const cancelled = await doIKnowSomething();
  assert.deepEqual(rows(cancelled)[0].slice(0, 4), ["Religion", "Trained", "12", "Failure"]);
  assert.doesNotMatch(cancelled.content, /Spend/);
  assert.equal(formulas.at(-1), "1d20");
  assert.equal(items.has(scholarly.id), false);
  assert.equal(items.has(etude.id), true);

  actor.synthetics.rollTwice = {};
  items.delete(etude.id);
  items.delete(knowTheEnemy.id);
  actor.synthetics.rollSubstitutions = { religion: [{ slug: "assurance", predicate: { test: () => true } }] };
  firstDie = 1;
  const assured = await doIKnowSomething();
  const assuredDocument = new JSDOM(assured.content).window.document;
  assert.deepEqual(rows(assured)[0].slice(0, 5), ["ReligionAssurance", "Trained", "16", "Success", "Failure"]);
  assert.deepEqual(rows(assured)[1], ["Undead Lore", "Trained", "+6", "7"]);
  assert.equal(assuredDocument.querySelector(".pza-rk-skill strong").title, "Assurance: 10, proficiency +6");
  assert.equal(assuredDocument.querySelector(".pza-rk-breakdown").textContent.trim(), "Proficiency +6");

  firstDie = 8;
  const tie = await doIKnowSomething();
  assert.deepEqual(rows(tie)[0].slice(0, 4), ["Religion", "Trained", "16", "Success"]);

  firstDie = 1;
  items.set(etude.id, etude);
  const betterFortune = await doIKnowSomething();
  assert.deepEqual(rows(betterFortune)[0].slice(0, 4), ["Religion", "Trained", "28*", "Critical Success"]);

  actor.synthetics.rollSubstitutions["undead-lore"] = [{ slug: "assurance" }];
  const assuredLore = await doIKnowSomething();
  assert.deepEqual(rows(assuredLore)[1], ["Undead LoreAssurance", "Trained", "+5", "15"]);

  actor.synthetics.rollSubstitutions = { "skill-check": [{
    slug: "assured-knowledge", predicate: { test: (options) => options.has("action:recall-knowledge") }
  }] };
  const assuredTarget = await doIKnowSomething();
  assert.deepEqual(rows(assuredTarget)[0].slice(0, 5), ["ReligionAssured Knowledge", "Trained", "16", "Success", "Failure"]);
  game.user.targets.clear();
  const assuredKnowledge = await doIKnowSomething();
  assert.deepEqual(rows(assuredKnowledge), [
    ["ArcanaAssured Knowledge", "Untrained", "+0", "10"],
    ["ReligionAssured Knowledge", "Trained", "+6", "16"],
    ["Undead LoreAssured Knowledge", "Trained", "+5", "15"]
  ]);

  items.set(etude.id, etude);
  globalThis.ChatMessage.create = async () => { throw new Error("Chat unavailable"); };
  await assert.rejects(doIKnowSomething(), /Chat unavailable/);
  assert.equal(items.has(etude.id), true);
});

test("Defensive Advance validates a one-move path, prompts for MAP and ambiguous weapons, and rolls hit damage", async () => {
  const steps = [];
  const warnings = [];
  const scene = { walls: [] };
  const makeDocument = (x, y) => ({
    x, y, elevation: 0, parent: scene,
    getSnappedPosition: (position) => position,
    getCenterPoint(position = this) { return { x: position.x + 50, y: position.y + 50 }; },
    getOccupiedGridSpaceOffsets(position = this) { return [{ i: position.y / 100, j: position.x / 100 }]; }
  });
  const source = makeDocument(0, 100);
  source.uuid = "Scene.test.Token.source";
  source.move = async (path) => {
    steps.push("move");
    Object.assign(source, path.at(-1));
    return true;
  };
  const enemy = { name: "Skeleton <Guard>", actor: { name: "Skeleton" }, document: makeDocument(300, 100) };
  const distance = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) / 100 * 5;
  enemy.distanceTo = (position) => distance(enemy.document, position);
  const context = { outcome: "success" };
  let degree = 2;
  let selectedMap;
  const makeStrike = (label, category = "martial") => ({
    label, ready: true, item: { isMelee: true, category },
    variants: [0, 1, 2].map((mapIncreases) => ({ roll: async ({ target, callback }) => {
      assert.equal(target, enemy);
      selectedMap = mapIncreases;
      steps.push(label);
      callback(null, null, { flags: { pf2e: { context } } });
      return { degreeOfSuccess: degree };
    } })),
    damage: async ({ event, ...params }) => {
      assert.deepEqual(params, { target: enemy, checkContext: context, mapIncreases: selectedMap });
      assert.equal(event.shiftKey, true);
      steps.push("damage");
    },
    critical: async ({ event, ...params }) => {
      assert.deepEqual(params, { target: enemy, checkContext: context, mapIncreases: selectedMap });
      assert.equal(event.shiftKey, false);
      steps.push("critical");
    }
  });
  const spear = makeStrike("Spear");
  const mace = makeStrike("Mace");
  const actor = { isOwner: true, isEnemyOf: (target) => target === enemy.actor, heldShield: {}, getReach: ({ weapon }) => weapon.reach ?? 5,
    itemTypes: { feat: [{ slug: "defensive-advance" }] }, system: {
      actions: [spear, makeStrike("Fist", "unarmed")], attributes: { shield: { raised: false } },
      movement: { speeds: { land: { value: 15 } } }
    } };
  let cost = 15;
  const token = { actor, document: source, distanceTo: (target) => distance(source, target.document),
    findMovementPath: (path) => ({ promise: Promise.resolve(path) }),
    measureMovementPath: (path) => ({ cost: cost ?? distance(path[0], path.at(-1)) }) };
  globalThis.canvas = { tokens: { controlled: [token], placeables: [token, enemy, { document: makeDocument(200, 100) }] },
    grid: {
      distance: 5,
      units: "ft",
      getAdjacentOffsets: ({ i, j }) => [-1, 0, 1].flatMap((dy) => [-1, 0, 1]
        .filter((dx) => dx || dy).map((dx) => ({ i: i + dy, j: j + dx }))),
      getCenterPoint: ({ i, j }) => ({ x: j * 100 + 50, y: i * 100 + 50 })
    } };
  globalThis.MouseEvent = new JSDOM().window.MouseEvent;
  globalThis.game = { user: { targets: new Set([enemy]), settings: { showDamageDialogs: true } }, pf2e: { actions: { raiseAShield: async () => {
    steps.push("raise");
    actor.system.attributes.shield.raised = true;
  } } } };
  globalThis.ui = { notifications: { warn: (warning) => warnings.push(warning) } };
  let form = null;
  let prompt;
  globalThis.foundry = { applications: { api: { DialogV2: { input: async ({ content }) => {
    steps.push("choose");
    prompt = new JSDOM(content).window.document;
    return form;
  } } } } };

  game.user.targets.add({ actor: {} });
  assert.equal(await openDefensiveAdvance(), null);
  assert.match(warnings.at(-1), /target one enemy/);
  game.user.targets = new Set([enemy]);
  cost = 16;
  assert.equal(await openDefensiveAdvance({ mapIncreases: 0 }), null);
  assert.match(warnings.at(-1), /one move/);
  assert.deepEqual(steps, []);

  cost = 15;
  assert.equal(await openDefensiveAdvance(), null);
  assert.deepEqual(steps, ["choose"]);
  assert.equal(actor.system.attributes.shield.raised, false);
  assert.equal(source.x, 0);
  assert.equal(prompt.querySelector('[name="weapon"]'), null);
  assert.equal(prompt.querySelector('label[for="pza-advance-map"]').textContent, "MAP");
  assert.deepEqual([...prompt.querySelectorAll("p")].map((paragraph) => paragraph.textContent),
    ["Target Skeleton <Guard>", "Current distance 15 ft"]);
  assert.deepEqual([...prompt.querySelectorAll('[name="mapIncreases"] option')].map((option) => option.value), ["0", "1", "2"]);

  form = { mapIncreases: "1" };
  steps.length = 0;
  assert.equal((await openDefensiveAdvance()).degreeOfSuccess, 2);
  assert.deepEqual(steps, ["choose", "raise", "move", "Spear", "damage"]);
  assert.equal(selectedMap, 1);
  assert.equal(source.x, 200);
  assert.notEqual(source.y, 100);

  actor.system.actions.push(mace);
  degree = 3;
  game.user.settings.showDamageDialogs = false;
  form = { weapon: "1", mapIncreases: "2" };
  steps.length = 0;
  await openDefensiveAdvance();
  assert.deepEqual(steps, ["choose", "Mace", "critical"]);
  assert.equal(selectedMap, 2);
  assert.equal(prompt.querySelector('[name="weapon"]').options.length, 2);
  assert.equal(prompt.querySelector("p:last-of-type").textContent, "Current distance 5 ft");

  degree = 1;
  steps.length = 0;
  await openDefensiveAdvance({ mapIncreases: 0 });
  assert.deepEqual(steps, ["choose", "Mace"]);
  assert.equal(selectedMap, 0);
  assert.equal(prompt.querySelector('[name="mapIncreases"]'), null);

  actor.system.actions = [spear];
  spear.item.reach = 10;
  Object.assign(source, { x: 0, y: 100 });
  cost = null;
  steps.length = 0;
  await openDefensiveAdvance({ mapIncreases: 0 });
  assert.deepEqual(steps, ["move", "Spear"]);
  assert.equal(source.x, 100);
  assert.equal(token.distanceTo(enemy), 10);

  steps.length = 0;
  await openDefensiveAdvance({ mapIncreases: 0 });
  assert.deepEqual(steps, ["Spear"]);
});

test("compiled Macro pack provides the module hotbar macros", async () => {
  const manifest = JSON.parse(readFileSync(join(root, "module.json"), "utf8"));
  const pack = manifest.packs.find(({ name }) => name === "zone-macros");

  assert.equal(pack.type, "Macro");

  const scratchRoot = join(root, "test-results");

  mkdirSync(scratchRoot, { recursive: true });

  const scratch = mkdtempSync(join(scratchRoot, "pf2e-zone-macro-pack-"));

  try {
    const packCopy = join(scratch, "pack");

    cpSync(join(root, pack.path), packCopy, { recursive: true });

    const records = await compiledPackRecords(packCopy);

    assert.equal(records.length, expectedMacros.size);
    assert.equal(new Set(records.map((macro) => macro.name)).size, records.length, "Macro names must be unique");
    assert.equal(records.filter((macro) => macro.name === "Set Hero Points").length, 1);

    for (const macro of records) {
      const expected = expectedMacros.get(macro._id);

      assert.ok(expected, `Unexpected macro ${macro._id}`);
      assert.match(macro._id, /^[A-Za-z0-9]{16}$/, "Foundry document IDs must have 16 characters");
      assert.equal(macro.name, expected.name);
      assert.equal(macro.type, "script");
      assert.equal(macro.ownership.default, expected.ownership ?? 2);
      assert.equal(macro.img, expected.image);
      if (expected.api) {
        assert.match(macro.command, /game\.modules\.get\("pf2e-zone-automation"\)/);
        assert.match(macro.command, new RegExp(`await zoneModule\\.api\\.${expected.api}\\(\\)`));
      }
    }

    const permissionMacro = records.find(({ name }) => name === "Configure Role Permissions");
    const runPermissionMacro = new Function("game", "ui", "foundry", "CONST", permissionMacro.command);
    const roles = { PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 };
    const warnings = [];
    const renders = [];
    const mockUi = { notifications: { warn: (message) => warnings.push(message) } };
    const permissionApp = { applications: { apps: { PermissionConfig: class {
      render(force) { renders.push(force); }
    } } } };
    for (const role of [roles.PLAYER, roles.TRUSTED, roles.ASSISTANT, roles.GAMEMASTER]) {
      runPermissionMacro({ user: { role, isGM: role >= roles.ASSISTANT } }, mockUi, permissionApp, { USER_ROLES: roles });
    }
    assert.deepEqual(warnings, Array(3).fill("GM access required."));
    assert.deepEqual(renders, [true]);

    for (const { image } of expectedMacros.values()) {
      if (!image.startsWith("modules/pf2e-zone-automation/")) continue;

      const imagePath = image.replace("modules/pf2e-zone-automation/", "");
      const imageData = readFileSync(join(root, imagePath));

      if (image.endsWith(".png")) {
        assert.equal(imageData.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      } else {
        assert.equal(imageData.subarray(0, 4).toString("ascii"), "RIFF");
        assert.equal(imageData.subarray(8, 12).toString("ascii"), "WEBP");
      }
    }
  } finally {
    assert.ok(scratch.startsWith(`${scratchRoot}${sep}`));
    rmSync(scratch, { recursive: true, force: true });
  }
});
