import { hasLineOfEffect } from "./line-of-effect.js";
import { escapeHtml } from "./utils.js";

const MOVEMENT_SPEEDS = { walk: "land", burrow: "burrow", climb: "climb", fly: "fly", swim: "swim" };
const running = new Set();

/** Identifies the equipped melee Strikes, using unarmed attacks if no weapon is ready. */
function readyStrikes(actor) {
  const strikes = (actor.system.actions ?? []).flatMap((strike) => [strike, ...(strike.altUsages ?? [])])
    .filter((strike) => strike.ready && strike.canAttack !== false && strike.item?.isMelee && strike.variants?.[0]?.roll);
  const weapons = strikes.filter((strike) => (strike.item.category ?? strike.item.system?.category) !== "unarmed");
  return weapons.length ? weapons : strikes;
}

/** Collects the Strike and its attack number before changing the shield or token. */
async function chooseAttack(strikes, mapIncreases, token, target) {
  if (strikes.length === 1 && mapIncreases !== undefined) return { strike: strikes[0], mapIncreases };

  const distance = token.distanceTo(target);
  const distanceLabel = Number.isFinite(distance) ? `${distance} ${canvas.grid.units ?? ""}`.trim() : "Unavailable";
  const targetDetails = `<p><strong>Target</strong> ${escapeHtml(target.name)}</p>
    <p><strong>Current distance</strong> ${escapeHtml(distanceLabel)}</p>`;
  const weaponField = strikes.length > 1
    ? `<div class="form-group"><label for="pza-charge-weapon">Weapon</label><select id="pza-charge-weapon" name="weapon">${strikes.map((strike, index) =>
      `<option value="${index}">${escapeHtml(strike.label)}</option>`).join("")}</select></div>`
    : "";
  const mapField = mapIncreases === undefined ? `<div class="form-group">
    <label for="pza-advance-map">MAP</label>
    <select id="pza-advance-map" name="mapIncreases">
      <option value="0">First attack (no MAP)</option>
      <option value="1">Second attack</option>
      <option value="2">Third or later attack</option>
    </select>
  </div>` : "";
  const form = await foundry.applications.api.DialogV2.input({
    window: { title: "Defensive Advance" },
    content: `<div>${targetDetails}${weaponField}${mapField}</div>`,
    ok: { label: "Advance" },
    rejectClose: false
  });
  if (!form) return null;
  return { strike: strikes[Number(form.weapon ?? 0)], mapIncreases: mapIncreases ?? Number(form.mapIncreases) };
}

/** Represents a grid cell independently of a token's elevation within the scene level. */
function cellKey({ i, j }) {
  return `${i},${j}`;
}

/** Checks whether two pixel rectangles share interior space. */
function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Returns prospective Strike positions and a footprint check for the scene's grid. */
function strikePositions(source, target, grid, reach) {
  const neighbors = canvas.tokens.placeables.map(({ document }) => document).filter((other) =>
    other !== source && other.level === source.level && other.elevation === source.elevation);
  const origin = { x: source.x, y: source.y, elevation: source.elevation };

  if (grid.isGridless) {
    const size = source.getSize();
    const bounds = { x: target.x, y: target.y, ...target.getSize() };
    const left = bounds.x - size.width;
    const right = bounds.x + bounds.width;
    const top = bounds.y - size.height;
    const bottom = bounds.y + bounds.height;
    const x = Math.max(left, Math.min(right, source.x));
    const y = Math.max(top, Math.min(bottom, source.y));
    const occupied = neighbors.map((other) => ({ x: other.x, y: other.y, ...other.getSize() }));
    const approach = Math.atan2(source.y - target.y, source.x - target.x);
    const radius = reach * grid.size / grid.distance;
    const rangePositions = Array.from({ length: 8 }, (_, i) => {
      const angle = approach + i * Math.PI / 4;
      return { x: target.x + Math.trunc(radius * Math.cos(angle)), y: target.y + Math.trunc(radius * Math.sin(angle)) };
    });
    return {
      positions: [...rangePositions, { x: left, y }, { x: right, y }, { x, y: top }, { x, y: bottom }],
      /** Lets tokens touch a footprint edge while keeping interiors separate. */
      isOpen: (position) => !occupied.some((other) => overlaps({ ...position, ...size }, other))
    };
  }

  const occupied = new Set(neighbors.flatMap((other) => other.getOccupiedGridSpaceOffsets().map(cellKey)));
  let frontier = target.getOccupiedGridSpaceOffsets();
  const nearby = new Map(frontier.map(({ i, j }) => [cellKey({ i, j }), { i, j }]));
  for (let step = 0; step < Math.ceil(reach / grid.distance); step++) {
    const next = new Map(frontier.flatMap(({ i, j }) => grid.getAdjacentOffsets({ i, j }))
      .filter((offset) => !nearby.has(cellKey(offset))).map((offset) => [cellKey(offset), offset]));
    for (const [key, offset] of next) nearby.set(key, offset);
    frontier = [...next.values()];
  }
  const sourceCenters = source.getOccupiedGridSpaceOffsets().map(({ i, j }) => grid.getCenterPoint({ i, j }));
  return {
    positions: [...nearby.values()].map((offset) => grid.getCenterPoint(offset)).flatMap((point) =>
      sourceCenters.map((center) => source.getSnappedPosition({
        x: origin.x + point.x - center.x,
        y: origin.y + point.y - center.y,
        elevation: origin.elevation
      }))),
    /** Keeps every cell of the source footprint clear of other tokens. */
    isOpen: (position) => {
      const footprint = source.getOccupiedGridSpaceOffsets(position).map(cellKey);
      return footprint.length > 0 && footprint.every((cell) => !occupied.has(cell));
    }
  };
}

/** Measures a proposed position using PF2e's normal token distance and reach rules. */
function distanceAt(token, target, position, reach) {
  const bounds = token.mechanicalBounds?.clone();
  if (bounds) {
    bounds.x += position.x - token.document.x;
    bounds.y += position.y - token.document.y;
  }
  return target.distanceTo({ ...position, document: token.document, mechanicalBounds: bounds }, { reach });
}

/** Finds a reachable endpoint as far from the target as the weapon allows. */
async function chargePath(token, target, reach) {
  const source = token.document;
  if (!Number.isFinite(reach) || source.level !== target.document.level || source.elevation !== target.document.elevation) return null;

  const { positions, isOpen } = strikePositions(source, target.document, canvas.grid, reach);
  const start = { x: source.x, y: source.y, elevation: source.elevation };
  const targetCenter = target.document.getCenterPoint();
  /** Checks melee access from a prospective endpoint, including walls between the two tokens. */
  const canStrikeFrom = (position) => isOpen(position)
    && hasLineOfEffect(source.parent, source.getCenterPoint(position), targetCenter);
  if (token.distanceTo(target, { reach }) <= reach && canStrikeFrom(start)) return [];

  const action = Object.hasOwn(MOVEMENT_SPEEDS, source.movementAction) ? source.movementAction : "walk";
  const speed = token.actor.system.movement?.speeds?.[MOVEMENT_SPEEDS[action]]?.value;
  if (!(speed > 0) || token.actor.hasCondition?.("immobilized") || (action === "walk" && token.actor.hasCondition?.("prone"))) return null;

  const destinations = new Map(positions.filter(canStrikeFrom).map(({ x, y }) => [`${x},${y}`, { ...start, x, y, action }]));
  const candidates = [...destinations.values()].map((destination) => ({ destination, distance: distanceAt(token, target, destination, reach) }))
    .filter(({ distance }) => distance <= reach).sort((a, b) => b.distance - a.distance);
  let best = null;
  let bestDistance = 0;
  let bestCost = speed;
  for (const { destination, distance } of candidates) {
    if (best && distance < bestDistance) break;
    const path = await token.findMovementPath([start, destination], { constrainOptions: { maxCost: bestCost } }).promise;
    const end = path?.at(-1);
    if (!end || end.x !== destination.x || end.y !== destination.y) continue;
    const { cost } = token.measureMovementPath(path);
    if (Number.isFinite(cost) && cost <= bestCost && (!best || cost < bestCost)) {
      best = path.slice(1);
      bestDistance = distance;
      bestCost = cost;
    }
  }
  return best;
}

/** Runs Defensive Advance as a shield raise, normal token movement, and a PF2e Strike. */
export async function openDefensiveAdvance({ mapIncreases: requestedMap } = {}) {
  const [token] = canvas.tokens?.controlled ?? [];
  const [target] = game.user.targets ?? [];
  if (canvas.tokens?.controlled.length !== 1 || game.user.targets?.size !== 1 || !token?.actor?.isOwner
    || !target?.actor || target === token || !token.actor.isEnemyOf?.(target.actor)) {
    ui.notifications.warn("Select one token you control and target one enemy.");
    return null;
  }

  const { actor } = token;
  const id = token.document.uuid;
  if (running.has(id)) return null;
  running.add(id);
  try {
    const featsAndActions = [...(actor.itemTypes.feat ?? []), ...(actor.itemTypes.action ?? [])];
    if (!featsAndActions.some((item) => item.slug === "defensive-advance")) {
      throw new Error(`${actor.name} does not have Defensive Advance.`);
    }
    const shield = actor.heldShield;
    if (!shield || shield.isBroken || shield.isDestroyed) throw new Error("Wield an intact shield to use Defensive Advance.");
    const strikes = readyStrikes(actor).filter((strike) => requestedMap === undefined || strike.variants[requestedMap]?.roll);
    if (!strikes.length) throw new Error("No eligible readied melee Strike is available.");
    const attack = await chooseAttack(strikes, requestedMap, token, target);
    if (!attack) return null;
    const { strike, mapIncreases } = attack;
    if (!strike?.variants[mapIncreases]?.roll) throw new Error("The selected Strike or attack number is unavailable.");

    const reach = actor.getReach({ action: "attack", weapon: strike.item });
    const path = await chargePath(token, target, reach);
    if (path === null) throw new Error("No open space within the weapon's reach is accessible in one move.");
    if (!actor.system.attributes.shield?.raised) await game.pf2e.actions.raiseAShield({ actors: [actor] });
    if (!actor.system.attributes.shield?.raised) throw new Error("The shield could not be raised.");

    if (path.length && !(await token.document.move(path, { showRuler: true }))) {
      throw new Error("Movement stopped before the charge reached its destination.");
    }
    if (path.length) await token.movementAnimationPromise;
    const position = { x: token.document.x, y: token.document.y, elevation: token.document.elevation };
    if (target.document.level !== token.document.level || target.document.elevation !== position.elevation
      || !strikePositions(token.document, target.document, canvas.grid, reach).isOpen(position)
      || !hasLineOfEffect(token.document.parent, token.document.getCenterPoint(), target.document.getCenterPoint())
      || !(token.distanceTo(target, { reach }) <= reach)) {
      throw new Error("The enemy is no longer within melee reach.");
    }

    let checkContext;
    const roll = await strike.variants[mapIncreases].roll({ target,
      options: ["action:defensive-advance"],
      callback: (_roll, _outcome, message) => { checkContext = message?.flags?.pf2e?.context; }
    });
    if (roll?.degreeOfSuccess === 2 || roll?.degreeOfSuccess === 3) {
      // PF2e's damage methods use Shift to toggle the user's damage-dialog setting.
      const event = new MouseEvent("click", { shiftKey: Boolean(game.user.settings?.showDamageDialogs) });
      const method = roll.degreeOfSuccess === 3 ? "critical" : "damage";
      await strike[method]({ target, checkContext, mapIncreases, event });
    }
    return roll;
  } catch (error) {
    ui.notifications.warn(error.message);
    return null;
  } finally {
    running.delete(id);
  }
}
