import { escapeHtml, readDocumentFlag } from "./utils.js";

const MODULE_ID = "pf2e-zone-automation";
const FLAG = "recallKnowledgeFortune";
const SKILLS = ["arcana", "crafting", "medicine", "nature", "occultism", "religion", "society"];
const TRAIT_SKILLS = {
  arcana: ["beast", "construct", "dragon", "elemental", "time"],
  crafting: ["construct"],
  nature: ["animal", "beast", "elemental", "fey", "fungus", "plant"],
  occultism: ["aberration", "astral", "dream", "ethereal", "ooze", "spirit", "time"],
  religion: ["celestial", "fiend", "monitor", "shade", "spirit", "undead"],
  society: ["giant", "humanoid"]
};
const RARITY_STEPS = { common: 2, uncommon: 3, rare: 4, unique: 5 };
const DC_ADJUSTMENTS = [-5, -2, 0, 2, 5, 10];
const OUTCOMES = ["criticalFailure", "failure", "success", "criticalSuccess"];
const OUTCOME_LABELS = ["Critical Failure", "Failure", "Success", "Critical Success"];
const RANKS = ["Untrained", "Trained", "Expert", "Master", "Legendary"];
const FORTUNE_EFFECTS = {
  oKxsDz4g7MMAfIob: { label: "Scholarly Recollection", trained: true },
  "0TB7pLXBiVPMB08U": { label: "Loremaster's Etude", trained: false }
};

/** Resolves official spell effects by compendium identity, including legacy copies with only a name. */
function getFortuneEffect(item) {
  const source = item.sourceId ?? item.flags?.core?.sourceId ?? item._stats?.compendiumSource;
  const name = item.name?.replace(/^(Spell )?Effect: /i, "").replaceAll("’", "'");
  return FORTUNE_EFFECTS[source?.split(".").at(-1)]
    ?? Object.values(FORTUNE_EFFECTS).find(({ label }) => label === name);
}

/** Collects active effects that can apply to one of the candidate checks. */
function activeFortuneEffects(actor) {
  return (actor.itemTypes.effect ?? []).flatMap((item) => {
    if (item.isExpired || item.system?.expired || item.remainingDuration?.expired) return [];
    const skillRules = item.rules?.filter(({ key, selector }) => key === "RollTwice" && [].concat(selector).includes("skill-check"));
    if (skillRules?.length && skillRules.every(({ ignored }) => ignored)) return [];
    const effect = getFortuneEffect(item);
    return effect ? [{ id: item.id, ...effect }] : [];
  });
}

/** Prepares the system's skill modifiers and predicates without running any roll hooks that spend effects. */
function prepareCheck(actor, slug, target, effects, label) {
  const skill = actor.skills[slug];
  const rank = skill.rank ?? (skill.proficient ? 1 : 0);
  const domains = skill.check.domains;
  const extraRollOptions = ["action:recall-knowledge", `action:recall-knowledge:${slug}`, `skill:rank:${rank}`,
    `check:statistic:${slug}`, "check:type:skill", "self:action:slug:recall-knowledge", "concentrate", "secret"];
  const options = skill.check.createRollOptions({ extraRollOptions, target });
  for (const rule of actor.rules ?? []) {
    if (!rule.ignored) rule.beforeRoll?.(domains, options);
  }

  const adjusted = skill.withRollOptions({ extraRollOptions: [...options], target }).check;
  const check = new game.pf2e.CheckModifier(slug, adjusted, [], options);
  const misfortune = domains.some((domain) => actor.synthetics.rollTwice?.[domain]?.some(
    (rule) => rule.keep === "lower" && rule.predicate.test(options)
  ));
  const fortune = misfortune ? [] : effects.filter((effect) => !effect.trained || rank > 0);
  const conditional = check.modifiers.filter(({ predicate }) =>
    /"action:recall-knowledge(?::[^"\\]*)?"/.test(JSON.stringify(predicate)));
  return { slug, label: label ?? skill.label, rank, modifier: check.totalModifier, domains, options, fortune,
    modifiers: check.modifiers.filter((modifier) => modifier.enabled), conditional };
}

/** Uses PF2e creature identification data when available and handles other creature and hazard targets. */
function prepareTarget(actor, target, lore, effects, feats) {
  const targetTraits = target.traits ?? new Set(target.system?.traits?.value ?? []);
  const identification = target.identificationDCs;
  const slugs = new Set(identification?.skills
    ?? Object.keys(TRAIT_SKILLS).filter((slug) => TRAIT_SKILLS[slug].some((trait) => targetTraits.has(trait))));
  // Giant is a humanoid trait in the remaster, but older creature data can list it alone.
  if (targetTraits.has("giant")) slugs.add("society");
  const unified = feats.get("unified-theory");
  const useUnified = unified && !slugs.has("arcana") && ["nature", "occultism", "religion"].some((slug) => slugs.has(slug));
  if (useUnified) slugs.add("arcana");
  const primary = [...slugs].filter((slug) => actor.skills[slug]).map((slug) =>
    prepareCheck(actor, slug, target, effects, slug === "arcana" && useUnified ? unified.name : undefined));
  const level = target.level;
  const levelDc = level > 20 ? level * 2 : 14 + level + Math.floor(Math.max(0, level) / 3);
  const step = RARITY_STEPS[target.rarity] ?? RARITY_STEPS.common;
  /** Pads each progression to the table width, using rarity steps for targets without system DCs. */
  const progression = (native, offset, length) => Array.from({ length }, (_, i) => {
    if (native) return native[i] ?? null;
    const adjustment = DC_ADJUSTMENTS[step + offset + i];
    return adjustment === undefined || !Number.isFinite(levelDc) ? null : levelDc + adjustment;
  });
  return {
    target,
    primary,
    checks: lore.map((slug) => prepareCheck(actor, slug, target, effects)),
    standardDcs: progression(identification?.standard?.progression, 0, 4),
    unspecificDcs: progression(identification?.lore?.[0]?.progression, -1, 6),
    specificDcs: progression(identification?.lore?.[1]?.progression, -2, 6)
  };
}

/** Calculates the outcome for the die actually used by this row, including conditional PF2e adjustments. */
function outcome(actor, row, die, dc) {
  const total = die + row.modifier;
  const delta = total - dc;
  const degree = delta >= 10 ? 3 : delta >= 0 ? 2 : delta <= -10 ? 0 : 1;
  /** Bounds natural roll and effect adjustments to PF2e's four degrees. */
  const clamp = (value) => Math.max(0, Math.min(3, value));
  const natural = clamp(degree + (die === 20 ? 1 : die === 1 ? -1 : 0));
  const options = new Set([...row.options, `check:total:${total}`, `check:total:natural:${die}`, `check:total:delta:${delta}`]);
  const adjustments = row.domains.flatMap((domain) => actor.synthetics.degreeOfSuccessAdjustments?.[domain] ?? [])
    .filter((adjustment) => adjustment.predicate?.test(adjustment.options ?? options) ?? true)
    .flatMap(({ adjustments }) => [adjustments.all, adjustments[OUTCOMES[natural]]].filter(Boolean));
  const modified = adjustments.map(({ amount, label }) => {
    const fixed = OUTCOMES.indexOf(amount);
    return { degree: fixed >= 0 ? fixed : clamp(natural + amount), label };
  }).reduce((best, result) => !best || result.degree >= best.degree ? result : best, null);
  const original = OUTCOME_LABELS[natural];
  return modified && modified.degree !== natural
    ? `<s>${original}</s> <span title="${escapeHtml(modified.label)}">${OUTCOME_LABELS[modified.degree]}</span>`
    : original;
}

/** Lists applied modifiers with optional detail and gives each row its shared normal or fortune die. */
function skillTable(actor, title, rows, dice, breakdown, dcs = []) {
  if (!rows.length) return "";
  const headings = dcs.map((dc, i) => `<th>#${i + 1} ${dc == null ? "—" : `DC ${dc}`}</th>`).join("");
  const body = rows.map((row) => {
    const die = row.fortune.length ? Math.max(...dice) : dice[0];
    const fortune = row.fortune.length ? ` <small title="${escapeHtml(row.fortune.map(({ label }) => label).join(", "))}">Fortune</small>` : "";
    const details = row.modifiers.filter(({ type }) => breakdown === "all"
      || (breakdown === "extra" && !["ability", "proficiency"].includes(type)))
      .map(({ label, signedValue }) => `${escapeHtml(label)} ${escapeHtml(signedValue)}`).join(", ");
    const cells = dcs.map((dc) => `<td>${dc == null ? "—" : outcome(actor, row, die, dc)}</td>`).join("");
    return `<tr><th scope="row">${escapeHtml(row.label)}${fortune}</th><td>${RANKS[row.rank]}</td>
      <td>${row.modifier >= 0 ? "+" : ""}${row.modifier}</td><td>${die + row.modifier}</td>${cells}</tr>
      ${details ? `<tr><td colspan="${4 + dcs.length}"><small>${details}</small></td></tr>` : ""}`;
  }).join("");
  return `<table><caption>${title}</caption><thead><tr><th>Skill</th><th>Rank</th><th>Mod</th><th>Total</th>${headings}</tr></thead><tbody>${body}</tbody></table>`;
}

/** Shows situational Recall Knowledge modifiers that were inapplicable across the displayed skills. */
function potentialModifiers(rows) {
  const modifiers = rows.flatMap(({ conditional }) => conditional);
  const applied = new Set(modifiers.filter(({ enabled }) => enabled).map(({ slug }) => slug));
  const potential = new Map(modifiers.filter(({ slug }) => !applied.has(slug)).map((modifier) => [modifier.slug, modifier]));
  if (!potential.size) return "";
  return `<p>Potential modifiers: ${[...potential.values()].map(({ label, signedValue }) =>
    `${escapeHtml(label)} ${escapeHtml(signedValue)}`).join(", ")}</p>`;
}

/** Displays the GM's lore DC progression and skill candidates for a target. */
function targetReport(actor, group, dice, breakdown) {
  const { target, primary, checks, standardDcs, specificDcs, unspecificDcs } = group;
  /** Marks attempts beyond the end of the DC progression with a dash. */
  const loreDcs = (label, dcs) => `<tr><th scope="row">${label}</th>${dcs.map((dc) => `<td>${dc ?? "—"}</td>`).join("")}</tr>`;
  return `<h4>vs. ${escapeHtml(target.name)}</h4>
    ${skillTable(actor, "Identification skills", primary, dice, breakdown, standardDcs)}
    <table><caption>Lore DCs by attempt</caption><tbody>${loreDcs("Unspecific", unspecificDcs)}${loreDcs("Specific", specificDcs)}</tbody></table>
    ${skillTable(actor, "Lore skills", checks, dice, breakdown)}${potentialModifiers([...primary, ...checks])}`;
}

/** Gives only the GM a way to spend the selected fortune effect after choosing the applicable row. */
export function registerRecallKnowledgeChat() {
  Hooks.on("renderChatMessageHTML", (message, html) => {
    if (!game.user.isGM) return;
    const flag = readDocumentFlag(message, MODULE_ID, FLAG);
    const controls = html.querySelector(".pza-recall-knowledge [data-fortune-controls]");
    if (!flag || !controls) return;
    if (flag.spent) {
      controls.textContent = `${flag.spent} spent.`;
      return;
    }
    const buttons = [...controls.querySelectorAll("button[data-effect-id]")];
    for (const button of buttons) {
      button.onclick = async () => {
        const { effectId } = button.dataset;
        if (!flag.effectIds.includes(effectId)) return;
        for (const option of buttons) option.disabled = true;
        try {
          const actor = await fromUuid(flag.actorUuid);
          const available = actor && activeFortuneEffects(actor).find(({ id }) => id === effectId);
          if (!available) {
            button.textContent = "Effect unavailable";
            for (const option of buttons) option.disabled = option === button;
            return;
          }
          await actor.items.get(effectId).delete();
          controls.textContent = `${available.label} spent.`;
          await message.setFlag(MODULE_ID, FLAG, { ...flag, spent: available.label });
        } catch (error) {
          for (const option of buttons) option.disabled = false;
          ui.notifications.error(`Could not finish recording the fortune effect: ${error.message}`);
        }
      };
    }
  });
}

/** Rolls shared secret dice and posts all candidate skills, DCs, and outcomes exclusively to GMs. */
export async function doIKnowSomething() {
  const controlled = canvas.tokens?.controlled ?? [];
  const token = controlled[0]?.document;
  const actor = token?.actor ?? game.user.character;
  if (controlled.length > 1 || !actor?.isOfType("character", "npc") || (!game.user.isGM && !actor.isOwner)) {
    ui.notifications.warn("Select one token you control or assign a character to roll Recall Knowledge.");
    return;
  }
  const whisper = ChatMessage.getWhisperRecipients("GM").map((user) => user.id);
  if (!whisper.length) return;

  const effects = activeFortuneEffects(actor);
  const feats = new Map(actor.itemTypes.feat.map((item) => [item.slug, item]));
  const lore = Object.values(actor.skills).filter((skill) => skill.lore).map((skill) => skill.slug);
  const targets = [...game.user.targets].map((target) => target.actor).filter((target) => target?.isOfType("creature", "hazard"));
  const groups = targets.map((target) => prepareTarget(actor, target, lore, effects, feats));
  const general = groups.length ? [] : [...SKILLS, ...lore].filter((slug) => actor.skills[slug])
    .map((slug) => prepareCheck(actor, slug, null, effects));
  const rows = [...general, ...groups.flatMap(({ primary, checks }) => [...primary, ...checks])];
  const available = new Map(rows.flatMap((row) => row.fortune).map((effect) => [effect.id, effect]));
  const roll = await new Roll(available.size ? "2d20" : "1d20").evaluate({ allowInteractive: false });
  const dice = roll.dice[0].results.map(({ result }) => result);
  const breakdown = game.settings.settings.has("xdy-pf2e-workbench.rkBreakdown")
    ? game.settings.get("xdy-pf2e-workbench", "rkBreakdown") : "all";
  const output = groups.length ? groups.map((group) => targetReport(actor, group, dice, breakdown)).join("")
    : skillTable(actor, "Recall Knowledge skills", general, dice, breakdown) + potentialModifiers(general);
  const reminders = ["dubious-knowledge", "unmistakable-lore"].filter((slug) => feats.has(slug))
    .map((slug) => `<li>@UUID[${feats.get(slug).uuid}]{${escapeHtml(feats.get(slug).name)}}</li>`).join("");
  const buttons = [...available.values()].map(({ id, label }) =>
    `<button type="button" data-effect-id="${escapeHtml(id)}">Spend ${escapeHtml(label)}</button>`).join("");

  return ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor, token }),
    whisper,
    blind: true,
    flags: { [MODULE_ID]: { [FLAG]: { actorUuid: actor.uuid, effectIds: [...available.keys()] } } },
    content: `<section class="pza-recall-knowledge"><p><strong>Do I know something?</strong> Secret d20: ${dice[0]}
      ${available.size ? ` · Fortune dice: ${dice.join(" and ")} (kept ${Math.max(...dice)})` : ""}</p>
      ${output}${reminders ? `<ul>${reminders}</ul>` : ""}
      ${buttons ? `<div data-fortune-controls><p>Spend one applicable effect if you use a Fortune result.</p>${buttons}</div>` : ""}</section>`
  });
}
