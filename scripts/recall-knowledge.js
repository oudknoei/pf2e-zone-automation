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
const OUTCOME_SHORT = ["CrFail", "Fail", "Suc", "CrSuc"];
const RANKS = ["Untrained", "Trained", "Expert", "Master", "Legendary"];
const ASSURANCE_LABELS = { assurance: "Assurance", "assured-knowledge": "Assured Knowledge" };
const FORTUNE_EFFECTS = {
  oKxsDz4g7MMAfIob: { label: "Scholarly Recollection", trained: true, priority: 0 },
  "0TB7pLXBiVPMB08U": { label: "Loremaster's Etude", trained: false, priority: 1 },
  ZmoLNdkOWwZgSrti: { label: "Know the Enemy", trained: false, priority: 2 }
};
const rollsInProgress = new Set();

/** Resolves official spell effects by compendium identity, including legacy copies with only a name. */
function getFortuneEffect(item) {
  const source = item.sourceId ?? item.flags?.core?.sourceId ?? item._stats?.compendiumSource;
  const name = item.name?.replace(/^(Spell )?Effect: /i, "").replaceAll("\u2019", "'");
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
  }).sort((a, b) => a.priority - b.priority);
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
  // Assured Knowledge supplies a Recall Knowledge substitution even for an untrained skill.
  const substitution = misfortune ? null : domains
    .flatMap((domain) => actor.synthetics.rollSubstitutions?.[domain] ?? [])
    .find((rule) => (rule.slug === "assured-knowledge" || (rule.slug === "assurance" && rank > 0))
      && (rule.predicate?.test(options) ?? true));
  const proficiency = substitution ? check.modifiers.find(({ type, enabled }) => type === "proficiency" && enabled) : null;
  const assurance = proficiency ? { slug: substitution.slug, proficiency } : null;
  const conditional = check.modifiers.filter(({ predicate }) =>
    /"action:recall-knowledge(?::[^"\\]*)?"/.test(JSON.stringify(predicate)));
  return { slug, label: label ?? skill.label, rank, modifier: check.totalModifier, domains, options, fortune, assurance,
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

/** Calculates the outcome for the chosen roll or Assurance result, including conditional PF2e adjustments. */
function outcome(actor, row, result, dc) {
  const { die, total, assurance } = result;
  const delta = total - dc;
  const degree = delta >= 10 ? 3 : delta >= 0 ? 2 : delta <= -10 ? 0 : 1;
  /** Bounds natural roll and effect adjustments to PF2e's four degrees. */
  const clamp = (value) => Math.max(0, Math.min(3, value));
  const natural = clamp(degree + (die === 20 ? 1 : die === 1 ? -1 : 0));
  const options = new Set([...row.options, `check:total:${total}`, `check:total:natural:${die}`, `check:total:delta:${delta}`]);
  if (assurance) {
    options.add(`substitute:${assurance.slug}`);
    options.add("fortune");
  }
  const adjustments = row.domains.flatMap((domain) => actor.synthetics.degreeOfSuccessAdjustments?.[domain] ?? [])
    .filter((adjustment) => adjustment.predicate?.test(adjustment.options ?? options) ?? true)
    .flatMap(({ adjustments }) => [adjustments.all, adjustments[OUTCOMES[natural]]].filter(Boolean));
  const modified = adjustments.map(({ amount, label }) => {
    const fixed = OUTCOMES.indexOf(amount);
    return { degree: fixed >= 0 ? fixed : clamp(natural + amount), label };
  }).reduce((best, result) => !best || result.degree >= best.degree ? result : best, null);
  const finalDegree = modified?.degree ?? natural;
  const label = OUTCOME_LABELS[finalDegree];
  const title = finalDegree === natural ? label : `${label} (was ${OUTCOME_LABELS[natural]}: ${modified.label})`;
  return `<span class="pza-rk-outcome pza-rk-outcome-${finalDegree}" title="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">${OUTCOME_SHORT[finalDegree]}</span>`;
}

/** Lists applied modifiers with optional detail and gives each row its shared normal or fortune die. */
function skillTable(actor, title, rows, dice, breakdown, dcs = []) {
  if (!rows.length) return "";
  const identification = dcs.length > 0;
  const columns = identification ? 3 + dcs.length : 4;
  const headings = dcs.map((dc, i) => `<th scope="col"><span class="pza-rk-attempt">${i + 1}${["st", "nd", "rd"][i] ?? "th"}</span>${dc ?? "-"}</th>`).join("");
  const body = rows.map((row) => {
    const rolledDie = row.fortune.length ? Math.max(...dice) : dice[0];
    const assurance = row.assurance && 10 + row.assurance.proficiency.modifier > rolledDie + row.modifier ? row.assurance : null;
    const die = assurance ? 10 : rolledDie;
    const bonus = assurance ? assurance.proficiency.modifier : row.modifier;
    const total = die + bonus;
    const fortune = !assurance && row.fortune.length ? `<sup title="${escapeHtml(row.fortune[0].label)}">*</sup>` : "";
    const modifiers = assurance ? [assurance.proficiency] : row.modifiers;
    const details = modifiers.filter(({ type }) => breakdown === "all"
      || (breakdown === "extra" && !["ability", "proficiency"].includes(type)))
      .map(({ label, signedValue }) => `<span>${escapeHtml(label)} ${escapeHtml(signedValue)}</span>`).join("");
    const cells = dcs.map((dc) => `<td>${dc == null ? "-" : outcome(actor, row, { die, total, assurance }, dc)}</td>`).join("");
    const modifier = `${bonus >= 0 ? "+" : ""}${bonus}`;
    const assuranceLabel = assurance ? ASSURANCE_LABELS[assurance.slug] : "";
    const breakdownTitle = assurance ? `${assuranceLabel}: 10, proficiency ${modifier}` : `d20 ${die}, modifier ${modifier}`;
    const rank = RANKS[row.rank] ?? RANKS[0];
    return `<tr class="pza-rk-skill"><th scope="row">${escapeHtml(row.label)}${assurance ? `<small class="pza-rk-assurance">${assuranceLabel}</small>` : ""}</th>
      <td><span class="pza-rk-rank pza-rk-rank-${row.rank}" title="${rank}" aria-label="${rank}">${rank[0]}</span></td>
      ${identification ? "" : `<td>${modifier}</td>`}<td><strong title="${breakdownTitle}">${total}</strong>${fortune}</td>${cells}</tr>
      ${details ? `<tr class="pza-rk-breakdown"><td colspan="${columns}"><div class="pza-rk-modifiers">${details}</div></td></tr>` : ""}`;
  }).join("");
  return `<table class="${identification ? "pza-rk-identification" : "pza-rk-totals"}">
    ${title ? `<caption>${title}</caption>` : ""}<thead><tr><th scope="col">Skill</th><th scope="col" title="Proficiency">Prof</th>
    ${identification ? "" : '<th scope="col">Mod</th>'}<th scope="col">Total</th>${headings}</tr></thead><tbody>${body}</tbody></table>`;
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
  const attempts = ["1st", "2nd", "3rd", "4th", "5th", "6th"].map((label) => `<th scope="col">${label}</th>`).join("");
  return `<p class="pza-rk-target">vs. <strong>${escapeHtml(target.name)}</strong></p>
    ${skillTable(actor, "", primary, dice, breakdown, standardDcs)}
    <table class="pza-rk-lore-dcs"><caption>Lore DCs</caption><thead><tr><th scope="col">Lore</th>${attempts}</tr></thead>
    <tbody>${loreDcs("Unspecific", unspecificDcs)}${loreDcs("Specific", specificDcs)}</tbody></table>
    ${skillTable(actor, "Lore skills", checks, dice, breakdown)}${potentialModifiers([...primary, ...checks])}`;
}

/** Preserves the GM spend controls on older cards saved before the macro started spending both effects automatically. */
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
  if (rollsInProgress.has(actor.uuid)) return;
  rollsInProgress.add(actor.uuid);
  try {
    return await rollRecallKnowledge(actor, token, whisper);
  } finally {
    rollsInProgress.delete(actor.uuid);
  }
}

/** Rolls the candidate checks and spends one active fortune effect after the GM card posts. */
async function rollRecallKnowledge(actor, token, whisper) {
  const effects = activeFortuneEffects(actor);
  const feats = new Map(actor.itemTypes.feat.map((item) => [item.slug, item]));
  const lore = Object.values(actor.skills).filter((skill) => skill.lore).map((skill) => skill.slug);
  const targets = [...game.user.targets].map((target) => target.actor).filter((target) => target?.isOfType("creature", "hazard"));
  const groups = targets.map((target) => prepareTarget(actor, target, lore, effects, feats));
  const general = groups.length ? [] : [...SKILLS, ...lore].filter((slug) => actor.skills[slug])
    .map((slug) => prepareCheck(actor, slug, null, effects));
  const rows = [...general, ...groups.flatMap(({ primary, checks }) => [...primary, ...checks])];
  const applicable = new Set(rows.flatMap((row) => row.fortune));
  const fortune = effects.find((effect) => applicable.has(effect));
  const spent = fortune ?? effects[0];
  for (const row of rows) row.fortune = row.fortune.filter((effect) => effect === fortune);

  const roll = await new Roll(fortune ? "2d20" : "1d20").evaluate({ allowInteractive: false });
  const dice = roll.dice[0].results.map(({ result }) => result);
  const breakdown = game.settings.settings.has("xdy-pf2e-workbench.rkBreakdown")
    ? game.settings.get("xdy-pf2e-workbench", "rkBreakdown") : "all";
  const output = groups.length ? groups.map((group) => targetReport(actor, group, dice, breakdown)).join("")
    : skillTable(actor, "Recall Knowledge skills", general, dice, breakdown) + potentialModifiers(general);
  const reminders = ["dubious-knowledge", "unmistakable-lore"].filter((slug) => feats.has(slug))
    .map((slug) => `<li>@UUID[${feats.get(slug).uuid}]{${escapeHtml(feats.get(slug).name)}}</li>`).join("");
  const fortuneNote = fortune ? `<p class="pza-rk-fortune"><strong>* Fortune</strong> ${dice.join(" / ")}, kept ${Math.max(...dice)}<br>
    ${escapeHtml(fortune.label)}</p>` : "";

  const message = await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor, token }),
    whisper,
    blind: true,
    content: `<section class="pza-recall-knowledge"><p class="pza-rk-heading"><strong>Do I know something?</strong> <span>d20 <b>${dice[0]}</b></span></p>
      ${fortuneNote}
      ${output}${reminders ? `<ul>${reminders}</ul>` : ""}</section>`
  });
  if (message && spent) {
    try {
      await actor.items.get(spent.id)?.delete();
    } catch (error) {
      console.error(`PF2e Zone Automation could not spend ${spent.label}`, error);
      ui.notifications.error(`Recall Knowledge was sent to the GM, but ${spent.label} could not be removed.`);
    }
  }
  return message;
}
