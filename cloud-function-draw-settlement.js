/**
 * Cloud Functions (Firebase Functions v2 - Scheduled Jobs) for Automated 00:00 UTC Draw Settlement
 * and Monthly Public Pool Distribution.
 *
 * Mirrors the exact client-side rules in `RaffleModels.kt` and `MonthlyPoolModels.kt`:
 *  - Named Firestore Database: `ai-studio-android-flagquiz-bf5fb558-058c-4197-86dc-c3aabb9903f6`
 *  - Minimum unique participants before settling (Rollover Protection):
 *      DAILY   (`raf_daily_draw`)   -> 10 unique entrants
 *      WEEKLY  (`raf_weekly_draw`)  -> 15 unique entrants
 *      MONTHLY (`raf_monthly_draw`) -> 25 unique entrants
 *    If fewer unique players entered by 00:00 UTC, ZERO tickets are forfeited — tickets & pool
 *    roll over safely to the next 00:00 UTC cycle and `rolloverCount` is incremented.
 *  - Hybrid 70/30 Cryptographically Secure Selection (`crypto.randomInt`):
 *      70% ticket-weighted share + 30% equal-chance lucky random across unique entrants.
 *  - Fixed Launch-Safe Winner Splits (paid as Coins to wallet):
 *      DAILY:   1 x $0.05 (5,000 Coins)
 *      WEEKLY:  1 x $0.25 + 3 x $0.05 (40,000 Coins total)
 *      MONTHLY: 1 x $1.00 + 1 x $0.50 + 1 x $0.25 + 5 x $0.05 (200,000 Coins total)
 *  - Monthly Public Pool (`settleMonthlyPublicPool`):
 *      Runs 5 minutes after the 1st-of-month 00:00 UTC draw so draw surpluses are included.
 *      Distributes `totalPoolCoins` proportionally to all players with 20+ completed quiz rounds
 *      (`monthlyAdWatches >= 20`) during the closing month.
 *
 * Deploy via Firebase CLI (`firebase deploy --only functions`) after initializing `functions/`.
 * Requires a composite or single-field collection-group index on `tickets.raffleId`.
 */
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");

initializeApp();

const DATABASE_ID = "ai-studio-android-flagquiz-bf5fb558-058c-4197-86dc-c3aabb9903f6";
const COINS_PER_USD = 100000;
const MIN_MONTHLY_POOL_WATCHES = 20;

const DRAW_SPECS = {
  DAILY: {
    raffleId: "raf_daily_draw",
    defaultTitle: "Daily 5,000 🪙 ($0.05) Draw",
    minParticipants: 10,
    fixedWinnerCounts: { 5: 1 }
  },
  WEEKLY: {
    raffleId: "raf_weekly_draw",
    defaultTitle: "Weekly $0.40 Prize Draw",
    minParticipants: 15,
    fixedWinnerCounts: { 25: 1, 5: 3 }
  },
  MONTHLY: {
    raffleId: "raf_monthly_draw",
    defaultTitle: "Monthly $2 Grand Draw",
    minParticipants: 25,
    fixedWinnerCounts: { 100: 1, 50: 1, 25: 1, 5: 5 }
  }
};

function formatUsd(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatUtcDateLabel(date) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return `${days[date.getUTCDay()]}, ${months[date.getUTCMonth()]} ${dd} · 00:00 UTC`;
}

function monthKeyForDate(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function previousMonthKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
  return monthKeyForDate(d);
}

function nextCycleUtc0Millis(cadence, nowMs) {
  const d = new Date(nowMs);
  d.setUTCHours(0, 0, 0, 0);
  if (cadence === "DAILY") {
    d.setUTCDate(d.getUTCDate() + 1);
    return d.getTime();
  }
  if (cadence === "WEEKLY") {
    const daysUntilMonday = (1 - d.getUTCDay() + 7) % 7;
    const addDays = daysUntilMonday === 0 ? 7 : daysUntilMonday;
    d.setUTCDate(d.getUTCDate() + addDays);
    return d.getTime();
  }
  // MONTHLY: 1st of next month at 00:00 UTC
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

/**
 * Cryptographically secure Hybrid 70/30 winner selection:
 * - 70% probability: pick uniformly from all tickets (weighted by player's ticket count)
 * - 30% probability: pick uniformly from unique entrants, then pick one of their tickets
 */
function pickHybridWinnerTicket(ticketsByUser) {
  const userIds = Array.from(ticketsByUser.keys()).filter((uid) => ticketsByUser.get(uid).length > 0);
  if (userIds.length === 0) return null;

  const roll = crypto.randomInt(0, 100);
  if (roll < 70) {
    const allTickets = [];
    for (const uid of userIds) {
      for (const ticket of ticketsByUser.get(uid)) {
        allTickets.push({ uid, ticket });
      }
    }
    return allTickets[crypto.randomInt(0, allTickets.length)];
  }

  const chosenUid = userIds[crypto.randomInt(0, userIds.length)];
  const userTickets = ticketsByUser.get(chosenUid);
  const chosenTicket = userTickets[crypto.randomInt(0, userTickets.length)];
  return { uid: chosenUid, ticket: chosenTicket };
}

function parseWinnerCounts(serialized, fallbackCounts) {
  if (!serialized || typeof serialized !== "string") return { ...fallbackCounts };
  const parsed = {};
  for (const part of serialized.split(",")) {
    const [k, v] = part.split(":").map((s) => Number(s.trim()));
    if (Number.isInteger(k) && k >= 5 && Number.isInteger(v) && v > 0) {
      parsed[k] = v;
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : { ...fallbackCounts };
}

function serializePastWinners(entries) {
  return entries
    .slice(0, 20)
    .map((w) =>
      [w.winnerName, w.countryFlag, w.winningTicket, w.prizeAmount, w.drawDate]
        .map((v) => String(v || "").replace(/[|]/g, " ").replace(/;;/g, " "))
        .join("|")
    )
    .join(";;");
}

async function settleDrawForCadence(cadence) {
  const spec = DRAW_SPECS[cadence];
  const db = getFirestore(DATABASE_ID);
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const drawDateLabel = formatUtcDateLabel(nowDate);
  const drawCycleId = `${spec.raffleId}_${nowDate.toISOString().slice(0, 10)}`;
  const nextDrawMs = nextCycleUtc0Millis(cadence, nowMs);

  const publicRef = db.collection("public_raffles").doc(spec.raffleId);
  const poolRef = db.collection("raffle_pools").doc(spec.raffleId);

  const [publicSnap, poolSnap, ticketsSnap] = await Promise.all([
    publicRef.get(),
    poolRef.get(),
    db.collectionGroup("tickets").where("raffleId", "==", spec.raffleId).get()
  ]);

  const publicData = publicSnap.exists ? publicSnap.data() : {};
  const poolData = poolSnap.exists ? poolSnap.data() : {};
  const raffleTitle = publicData.title || spec.defaultTitle;

  // Group tickets by parent user UID
  const ticketsByUser = new Map();
  const ticketRefsToClear = [];
  for (const doc of ticketsSnap.docs) {
    const parentUserRef = doc.ref.parent && doc.ref.parent.parent;
    if (!parentUserRef) continue;
    const uid = parentUserRef.id;
    const data = doc.data() || {};
    if (!ticketsByUser.has(uid)) ticketsByUser.set(uid, []);
    ticketsByUser.get(uid).push({
      ticketNumber: doc.id,
      prizeTierCents: Number(data.prizeTierCents || (data.prizeTierUsd ? data.prizeTierUsd * 100 : 5)),
      ref: doc.ref
    });
    ticketRefsToClear.push(doc.ref);
  }

  const uniqueEntrants = ticketsByUser.size;

  // Rollover Protection: preserve all tickets & pool funds until minParticipants reached
  if (uniqueEntrants < spec.minParticipants) {
    const nextRolloverCount = Number(publicData.rolloverCount || 0) + 1;
    await publicRef.set(
      {
        visibility: "public",
        cadenceName: cadence,
        drawTimestampMillis: nextDrawMs,
        participantCount: uniqueEntrants,
        totalTicketsSold: ticketRefsToClear.length,
        rolloverCount: nextRolloverCount,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    console.log(
      `[${cadence}] Rollover #${nextRolloverCount}: ${uniqueEntrants}/${spec.minParticipants} unique entrants. Next draw: ${new Date(nextDrawMs).toISOString()}`
    );
    return { settled: false, rolledOver: true, uniqueEntrants, nextRolloverCount };
  }

  const winnerCounts = parseWinnerCounts(poolData.winnerCountsSerialized, spec.fixedWinnerCounts);
  const sortedTiersDesc = Object.keys(winnerCounts)
    .map(Number)
    .sort((a, b) => b - a);

  // Pick winners for each prize slot (highest tier first, without duplicate user wins in same slot batch if possible)
  const selectedWinners = [];
  const availableByUser = new Map();
  for (const [uid, list] of ticketsByUser.entries()) {
    availableByUser.set(uid, [...list]);
  }

  for (const tierCents of sortedTiersDesc) {
    const slotCount = winnerCounts[tierCents] || 0;
    for (let i = 0; i < slotCount; i++) {
      const picked = pickHybridWinnerTicket(availableByUser);
      if (!picked) break;
      const prizeCoins = Math.round((tierCents / 100) * COINS_PER_USD);
      selectedWinners.push({
        uid: picked.uid,
        ticketNumber: picked.ticket.ticketNumber,
        tierCents,
        prizeAmount: formatUsd(tierCents),
        prizeCoins
      });
      // Remove picked user from remaining slots in this draw to spread wins fairly across unique players
      availableByUser.delete(picked.uid);
    }
  }

  const pastWinnerSummaries = [];

  // Credit each winner atomically
  for (let idx = 0; idx < selectedWinners.length; idx++) {
    const w = selectedWinners[idx];
    const userRef = db.collection("users").doc(w.uid);
    const winnerId = `${drawCycleId}_w${idx + 1}_${w.uid.slice(0, 6)}`;
    const winnerRef = db.collection("winners").doc(winnerId);
    const historyRef = userRef.collection("coin_history").doc(`draw_${winnerId}`);
    const userNotifRef = userRef.collection("notifications").doc(`draw_${winnerId}`);
    const topNotifRef = db.collection("notifications").doc(`draw_${winnerId}`);

    const profileSummary = await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      const u = userSnap.exists ? userSnap.data() : {};
      const winnerName = String(u.username || "GeoPlayer").slice(0, 40);
      const countryFlag = String(u.countryFlag || "🌍");

      tx.set(
        userRef,
        {
          coins: FieldValue.increment(w.prizeCoins),
          totalCoinsEarned: FieldValue.increment(w.prizeCoins),
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      tx.set(historyRef, {
        sourceTitle: `${raffleTitle} Winner`,
        category: "REWARD",
        amount: w.prizeCoins,
        detailNote: `Ticket ${w.ticketNumber} · ${w.prizeAmount} (${cadence})`,
        timestampMillis: nowMs,
        createdAt: FieldValue.serverTimestamp()
      });

      tx.set(winnerRef, {
        visibility: "public",
        raffleId: spec.raffleId,
        raffleTitle,
        cadenceName: cadence,
        drawCycleId,
        drawDate: drawDateLabel,
        drawTimestampMillis: nowMs,
        winnerUid: w.uid,
        winnerName,
        countryFlag,
        winningTicket: w.ticketNumber,
        prizeAmount: w.prizeAmount,
        prizeCoins: w.prizeCoins,
        createdAt: FieldValue.serverTimestamp()
      });

      const notifPayload = {
        userId: w.uid,
        category: "DRAW_WIN",
        title: `🎉 You Won ${w.prizeAmount} in ${raffleTitle}!`,
        message: `Winning Ticket ${w.ticketNumber} credited +${w.prizeCoins.toLocaleString("en-US")} Coins to your wallet.`,
        coinsDelta: w.prizeCoins,
        usdDelta: w.tierCents / 100,
        referenceCode: w.ticketNumber,
        deepLink: "mall",
        timestampMillis: nowMs,
        isRead: false,
        createdAt: FieldValue.serverTimestamp()
      };
      tx.set(userNotifRef, notifPayload);
      tx.set(topNotifRef, notifPayload);

      return { winnerName, countryFlag };
    });

    pastWinnerSummaries.push({
      winnerName: profileSummary.winnerName,
      countryFlag: profileSummary.countryFlag,
      winningTicket: w.ticketNumber,
      prizeAmount: w.prizeAmount,
      drawDate: drawDateLabel
    });
  }

  // Sweep any real draw surplus above fixed payout into Public Monthly Pool
  const allocatedUsd = selectedWinners.reduce((sum, w) => sum + w.tierCents / 100, 0);
  const poolUsd = Number(poolData.poolUsd || 0);
  const excessCoins = Math.max(0, Math.round((poolUsd - allocatedUsd) * COINS_PER_USD));
  if (excessCoins > 0) {
    const currentMonthKey = monthKeyForDate(nowDate);
    await db
      .collection("public_monthly_pool")
      .doc(currentMonthKey)
      .set(
        {
          monthKey: currentMonthKey,
          drawExcessCoins: FieldValue.increment(excessCoins),
          totalPoolCoins: FieldValue.increment(excessCoins),
          settleTimestampMillis: nextCycleUtc0Millis("MONTHLY", nowMs),
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
  }

  // Delete settled tickets in batches of 400
  for (let i = 0; i < ticketRefsToClear.length; i += 400) {
    const batch = db.batch();
    for (const ref of ticketRefsToClear.slice(i, i + 400)) {
      batch.delete(ref);
    }
    await batch.commit();
  }

  // Advance public raffle & reset private pool for next cycle
  const existingPast = String(publicData.pastWinnersSerialized || "");
  const newPastPrefix = serializePastWinners(pastWinnerSummaries);
  const mergedPast = [newPastPrefix, existingPast].filter(Boolean).join(";;").split(";;").slice(0, 20).join(";;");

  await Promise.all([
    publicRef.set(
      {
        visibility: "public",
        cadenceName: cadence,
        totalTicketsSold: 0,
        participantCount: 0,
        rolloverCount: 0,
        drawTimestampMillis: nextDrawMs,
        pastWinnersSerialized: mergedPast,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    ),
    poolRef.set(
      {
        poolUsd: 0,
        totalTicketsSold: 0,
        updatedAt: FieldValue.serverTimestamp()
      },
      { merge: true }
    )
  ]);

  console.log(
    `[${cadence}] Settled ${selectedWinners.length} winners from ${uniqueEntrants} entrants (${ticketRefsToClear.length} tickets). Excess -> Monthly Pool: +${excessCoins} coins.`
  );
  return { settled: true, winnersCount: selectedWinners.length, excessCoins };
}

exports.settleDailyDraws = onSchedule(
  {
    schedule: "0 0 * * *",
    timeZone: "Etc/UTC",
    region: "us-central1",
    timeoutSeconds: 120
  },
  async () => {
    await settleDrawForCadence("DAILY");
  }
);

exports.settleWeeklyDraws = onSchedule(
  {
    schedule: "0 0 * * 1",
    timeZone: "Etc/UTC",
    region: "us-central1",
    timeoutSeconds: 120
  },
  async () => {
    await settleDrawForCadence("WEEKLY");
  }
);

exports.settleMonthlyDraws = onSchedule(
  {
    schedule: "0 0 1 * *",
    timeZone: "Etc/UTC",
    region: "us-central1",
    timeoutSeconds: 180
  },
  async () => {
    await settleDrawForCadence("MONTHLY");
  }
);

exports.settleMonthlyPublicPool = onSchedule(
  {
    schedule: "5 0 1 * *",
    timeZone: "Etc/UTC",
    region: "us-central1",
    timeoutSeconds: 300
  },
  async () => {
    const db = getFirestore(DATABASE_ID);
    const nowMs = Date.now();
    const nowDate = new Date(nowMs);
    const closingMonthKey = previousMonthKey(nowDate);
    const newMonthKey = monthKeyForDate(nowDate);

    const closingRef = db.collection("public_monthly_pool").doc(closingMonthKey);
    const closingSnap = await closingRef.get();
    const closingData = closingSnap.exists ? closingSnap.data() : null;
    const totalPoolCoins = Number(closingData?.totalPoolCoins || 0);

    if (!closingData || closingData.lastSettledMonthKey === closingMonthKey || totalPoolCoins <= 0) {
      console.log(`[MONTHLY_POOL] No unsettled surplus for ${closingMonthKey} (coins=${totalPoolCoins}).`);
      return;
    }

    const qualifiedUsersSnap = await db
      .collection("users")
      .where("monthlyAdMonthKey", "==", closingMonthKey)
      .where("monthlyAdWatches", ">=", MIN_MONTHLY_POOL_WATCHES)
      .get();

    const qualified = qualifiedUsersSnap.docs.map((doc) => ({
      uid: doc.id,
      watches: Number(doc.data().monthlyAdWatches || 0)
    }));

    const totalQualifiedWatches = qualified.reduce((sum, u) => sum + u.watches, 0);
    if (totalQualifiedWatches <= 0) {
      // Carry forward surplus into the new month's pool
      await db
        .collection("public_monthly_pool")
        .doc(newMonthKey)
        .set(
          {
            monthKey: newMonthKey,
            drawExcessCoins: FieldValue.increment(totalPoolCoins),
            totalPoolCoins: FieldValue.increment(totalPoolCoins),
            settleTimestampMillis: nextCycleUtc0Millis("MONTHLY", nowMs),
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );
      await closingRef.set(
        { lastSettledMonthKey: closingMonthKey, updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
      console.log(`[MONTHLY_POOL] No qualified players (20+ rounds) for ${closingMonthKey}; rolled ${totalPoolCoins} coins to ${newMonthKey}.`);
      return;
    }

    let distributedTotal = 0;
    for (const player of qualified) {
      const shareCoins = Math.floor((totalPoolCoins * player.watches) / totalQualifiedWatches);
      if (shareCoins <= 0) continue;
      distributedTotal += shareCoins;

      const userRef = db.collection("users").doc(player.uid);
      const payoutId = `monthly_pool_${closingMonthKey}_${player.uid.slice(0, 6)}`;
      const batch = db.batch();
      batch.set(
        userRef,
        {
          coins: FieldValue.increment(shareCoins),
          totalCoinsEarned: FieldValue.increment(shareCoins),
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      batch.set(userRef.collection("coin_history").doc(payoutId), {
        sourceTitle: `Monthly Public Pool (${closingMonthKey})`,
        category: "REWARD",
        amount: shareCoins,
        detailNote: `${player.watches} completed quiz rounds share`,
        timestampMillis: nowMs,
        createdAt: FieldValue.serverTimestamp()
      });
      const notif = {
        userId: player.uid,
        category: "MONTHLY_POOL",
        title: `🌊 Monthly Pool Payout: +${shareCoins.toLocaleString("en-US")} Coins!`,
        message: `Your ${player.watches} completed quiz rounds in ${closingMonthKey} earned your share of the Public Monthly Pool.`,
        coinsDelta: shareCoins,
        usdDelta: shareCoins / COINS_PER_USD,
        referenceCode: closingMonthKey,
        deepLink: "mall",
        timestampMillis: nowMs,
        isRead: false,
        createdAt: FieldValue.serverTimestamp()
      };
      batch.set(userRef.collection("notifications").doc(payoutId), notif);
      batch.set(db.collection("notifications").doc(payoutId), notif);
      await batch.commit();
    }

    await Promise.all([
      closingRef.set(
        {
          lastSettledMonthKey: closingMonthKey,
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      ),
      db
        .collection("public_monthly_pool")
        .doc(newMonthKey)
        .set(
          {
            monthKey: newMonthKey,
            drawExcessCoins: 0,
            referralOverflowCoins: 0,
            totalPoolCoins: 0,
            totalAdWatches: 0,
            settleTimestampMillis: nextCycleUtc0Millis("MONTHLY", nowMs),
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        )
    ]);

    console.log(
      `[MONTHLY_POOL] Settled ${closingMonthKey}: distributed ${distributedTotal} coins across ${qualified.length} qualified players.`
    );
  }
);
