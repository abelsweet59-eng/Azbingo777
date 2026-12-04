const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const axios = require('axios');
const fs = require('fs');
const mongoose = require('mongoose');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 1e8
});

app.express = express;
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "8816726564:AAG3ETwx98oBfjDV8I-BipzEXGZCnJPFezg";
const ADMIN_CHAT_IDS = ["371093083", "7906963841"];
const LUDO_ALLOWED_USER_IDS = new Set(["371093083", "7906963841"]);

function isLudoAllowedUser(candidateId) {
    if (!candidateId) return false;
    return LUDO_ALLOWED_USER_IDS.has(String(candidateId).trim());
}

const claimedWelcomeBonusUsers = new Set();
const firstDepositReferralClaimedUsers = new Set();
const userWallets = {};
const allRegisteredUsers = new Set();
const userWalletLocks = new Map();

const LUDO_SEAT_COLORS = ['red', 'green', 'yellow', 'blue'];
const LUDO_ENTRY_FEE = 50;
const LUDO_WIN_POT_RATIO = 0.90;
const LUDO_GOAL_STEP = 56;
const LUDO_MAIN_TRACK_LEN = 52;
const LUDO_SAFE_PROGRESS_VALUES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const LUDO_TURN_WINDOW_MS = 15000;
const LUDO_AUTO_TICK_MS = 3000;
const LUDO_RESTART_DELAY_MS = 3500;

const LUDO_BASE_DICE_PERCENTS = [8, 10, 12, 14, 18, 38];
const LUDO_PERCENT_LOOP = [
    [8, 10, 12, 14, 18, 38],
    [6, 9, 11, 14, 20, 40],
    [8, 10, 12, 12, 18, 40],
    [7, 9, 11, 15, 19, 39]
];
let ludoRoundCounter = 1;
let ludoPercentLoopIndex = 0;

function generateLudoRoundId() {
    const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const yy = String(now.getUTCFullYear()).slice(-2);
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const seq = String(ludoRoundCounter++).padStart(3, '0');
    const rnd = Math.floor(100 + Math.random() * 900);
    return `LUDO-${yy}${mm}${dd}-${seq}${rnd}`;
}

function getNextLudoRoundProfile() {
    const loopWeights = LUDO_PERCENT_LOOP[ludoPercentLoopIndex % LUDO_PERCENT_LOOP.length];
    ludoPercentLoopIndex = (ludoPercentLoopIndex + 1) % LUDO_PERCENT_LOOP.length;
    return {
        roundId: generateLudoRoundId(),
        loopIndex: ludoPercentLoopIndex,
        basePercents: [...LUDO_BASE_DICE_PERCENTS],
        dicePercents: [...loopWeights]
    };
}

function makeFreshLudoTokens() {
    return [0, 1, 2, 3].map(id => ({ id, progress: -1 }));
}

function createServerHardBotForSolo(realColor, botIdx = 0) {
    const bCol = LUDO_SEAT_COLORS.find(c => c !== realColor) || 'green';
    const bName = 'አጫዋች';
    return {
        id: `hard_bot_${bCol}_${botIdx}`,
        userId: `hard_bot_${bCol}`,
        name: `${bName} [UNBEATABLE]`,
        shortName: bName,
        color: bCol,
        isReal: false,
        isHardBot: true,
        autoPilot: true,
        timeoutCycles: 0,
        turnDeadlineAt: null,
        consecutiveSixes: 0,
        lastDice: 6,
        tokens: makeFreshLudoTokens()
    };
}

function buildServerLudoRoster(existingRealPlayers = [], pendingQueue = [], existingHardBot = null) {
    const cleanReal = (Array.isArray(existingRealPlayers) ? existingRealPlayers : [])
        .filter(p => p && p.isReal)
        .slice(0, 4);

    if (cleanReal.length === 0) {
        return [];
    }

    const usedColors = new Set();
    const result = [];

    cleanReal.forEach((rp, idx) => {
        const col = LUDO_SEAT_COLORS.includes(rp.color) && !usedColors.has(rp.color)
            ? rp.color
            : (LUDO_SEAT_COLORS.find(c => !usedColors.has(c)) || LUDO_SEAT_COLORS[idx % 4]);
        usedColors.add(col);
        const tokens = Array.isArray(rp.tokens) && rp.tokens.length === 4
            ? rp.tokens.map((t, tIdx) => ({
                id: t && t.id !== undefined ? t.id : tIdx,
                progress: Number.isFinite(Number(t && t.progress))
                    ? Math.max(-1, Math.min(LUDO_GOAL_STEP, Number(t.progress)))
                    : -1
            }))
            : makeFreshLudoTokens();

        result.push({
            id: rp.id || `real_${rp.userId}_${col}`,
            userId: String(rp.userId),
            name: rp.name || rp.shortName || 'ተጫዋች',
            username: rp.username || rp.shortName || rp.name || 'ተጫዋች',
            shortName: rp.shortName || rp.name || 'ተጫዋች',
            color: col,
            isReal: true,
            isHardBot: false,
            autoPilot: Boolean(rp.autoPilot),
            timeoutCycles: Number(rp.timeoutCycles) || 0,
            turnDeadlineAt: rp.turnDeadlineAt ? Number(rp.turnDeadlineAt) : null,
            wantContinueNextRound: rp.wantContinueNextRound !== false,
            consecutiveSixes: Number(rp.consecutiveSixes) || 0,
            lastDice: Number(rp.lastDice) || 5,
            tokens
        });
    });

    const hasPending = Array.isArray(pendingQueue) && pendingQueue.length > 0;
    if (result.length === 1 && !hasPending) {
        const soloColor = result[0].color;
        const botSeat = existingHardBot
            ? {
                ...existingHardBot,
                color: LUDO_SEAT_COLORS.find(c => c !== soloColor) || 'green',
                isReal: false,
                isHardBot: true,
                autoPilot: true,
                shortName: 'አጫዋች',
                tokens: Array.isArray(existingHardBot.tokens) && existingHardBot.tokens.length === 4
                    ? existingHardBot.tokens
                    : makeFreshLudoTokens()
            }
            : createServerHardBotForSolo(soloColor, 0);
        result.push(botSeat);
    }

    return result;
}

const initialLudoProfile = getNextLudoRoundProfile();

let ludoLiveState = {
    version: 1,
    roundId: initialLudoProfile.roundId,
    dicePercents: initialLudoProfile.dicePercents,
    matchId: null,
    status: 'waiting_selection',
    players: [],
    realPlayersCount: 0,
    turnIndex: 0,
    turnDeadlineAt: null,
    lastDice: 6,
    awaitingMove: false,
    winner: null,
    pendingQueue: [],
    preStartSeconds: 0,
    preStartOpenSeatAvailable: false,
    preStartPromotedCount: 0,
    lastCaptureAt: 0,
    updatedAt: Date.now()
};

let ludoServerEngineInterval = null;
let ludoServerEngineBusy = false;
let ludoNextRoundTimer = null;
let lastBroadcastLudoAt = 0;

function broadcastLudoStateToAll(force = false) {
    const now = Date.now();
    if (!force && now - lastBroadcastLudoAt < 120) return;
    lastBroadcastLudoAt = now;
    ludoLiveState.updatedAt = now;

    io.emit('ludoSyncState', ludoLiveState);
}

function getMainTrackPosition(playerColor, progress) {
    if (typeof progress !== 'number' || progress < 0 || progress >= LUDO_MAIN_TRACK_LEN) {
        return null;
    }
    const colorOffsets = { red: 0, green: 13, yellow: 26, blue: 39 };
    const offset = colorOffsets[playerColor] ?? 0;
    return (offset + progress) % LUDO_MAIN_TRACK_LEN;
}

function applyLudoCaptures(players, movingPlayer, newProgress) {
    if (!Array.isArray(players) || !movingPlayer) return false;
    if (newProgress < 0 || newProgress >= LUDO_MAIN_TRACK_LEN) return false;
    if (LUDO_SAFE_PROGRESS_VALUES.has(newProgress)) return false;

    const targetTrackPos = getMainTrackPosition(movingPlayer.color, newProgress);
    if (targetTrackPos === null) return false;

    let capturedAny = false;
    for (const otherPlayer of players) {
        if (!otherPlayer || otherPlayer.id === movingPlayer.id) continue;
        if (otherPlayer.color === movingPlayer.color) continue;

        for (const tok of (otherPlayer.tokens || [])) {
            if (!tok || tok.progress < 0 || tok.progress >= LUDO_MAIN_TRACK_LEN) continue;
            if (LUDO_SAFE_PROGRESS_VALUES.has(tok.progress)) continue;

            const otherTrackPos = getMainTrackPosition(otherPlayer.color, tok.progress);
            if (otherTrackPos === targetTrackPos) {
                tok.progress = -1;
                capturedAny = true;
            }
        }
    }
    return capturedAny;
}

function sanitizeLudoPlayersForSync(playersArr = [], pendingQueue = []) {
    if (!Array.isArray(playersArr)) return [];
    const realOnes = playersArr.filter(p => p && p.isReal);
    const existingHardBot = playersArr.find(p => p && p.isHardBot) || null;
    const sliced = buildServerLudoRoster(realOnes, pendingQueue, existingHardBot);

    for (let i = 0; i < sliced.length; i++) {
        const pA = sliced[i];
        if (!pA || !Array.isArray(pA.tokens)) continue;
        for (const tokA of pA.tokens) {
            if (!tokA || tokA.progress < 0 || tokA.progress >= LUDO_MAIN_TRACK_LEN) continue;
            if (LUDO_SAFE_PROGRESS_VALUES.has(tokA.progress)) continue;
            const posA = getMainTrackPosition(pA.color, tokA.progress);
            if (posA === null) continue;

            for (let j = 0; j < sliced.length; j++) {
                if (i === j) continue;
                const pB = sliced[j];
                if (!pB || pB.color === pA.color || !Array.isArray(pB.tokens)) continue;
                for (const tokB of pB.tokens) {
                    if (!tokB || tokB.progress < 0 || tokB.progress >= LUDO_MAIN_TRACK_LEN) continue;
                    if (LUDO_SAFE_PROGRESS_VALUES.has(tokB.progress)) continue;
                    const posB = getMainTrackPosition(pB.color, tokB.progress);
                    if (posB === posA) {
                        tokB.progress = -1;
                    }
                }
            }
        }
    }

    return sliced;
}

function isLudoTokenMovableServer(token, diceValue) {
    if (!token || diceValue === null || diceValue === undefined) return false;
    if (token.progress === -1) return diceValue === 6;
    return token.progress >= 0 && token.progress + diceValue <= LUDO_GOAL_STEP;
}

function scoreBotMoveForToken(allPlayers, botPlayer, tok, diceValue) {
    const nextProg = (tok.progress === -1 && diceValue === 6)
        ? 0
        : Math.min(LUDO_GOAL_STEP, tok.progress + diceValue);
    let score = nextProg * 4;
    const opponents = (allPlayers || []).filter(p => p && p.id !== botPlayer.id);

    if (nextProg === LUDO_GOAL_STEP) score += 1000;
    else if (nextProg >= 51) score += 450;

    if (tok.progress === -1 && diceValue === 6) score += 320;

    if (nextProg >= 0 && nextProg < LUDO_MAIN_TRACK_LEN) {
        const targetPos = getMainTrackPosition(botPlayer.color, nextProg);
        if (!LUDO_SAFE_PROGRESS_VALUES.has(nextProg) && targetPos !== null) {
            for (const opp of opponents) {
                for (const ot of (opp.tokens || [])) {
                    if (ot.progress >= 0 && ot.progress < LUDO_MAIN_TRACK_LEN && !LUDO_SAFE_PROGRESS_VALUES.has(ot.progress)) {
                        const oppPos = getMainTrackPosition(opp.color, ot.progress);
                        if (oppPos === targetPos) score += 750;
                    }
                }
            }
        }
        if (LUDO_SAFE_PROGRESS_VALUES.has(nextProg)) score += 190;
    }

    return score;
}

function rollUnbeatableBotDiceAndToken(allPlayers, botPlayer) {
    const candidateRolls = [6, 6, 5, 4, 3, 2, 1];
    let bestRoll = 6;
    let bestToken = null;
    let bestOverallScore = -Infinity;

    for (const r of candidateRolls) {
        const movable = (botPlayer.tokens || []).filter(t => isLudoTokenMovableServer(t, r));
        if (movable.length === 0) continue;
        for (const tok of movable) {
            const s = scoreBotMoveForToken(allPlayers, botPlayer, tok, r) + (r === 6 ? 120 : 0);
            if (s > bestOverallScore) {
                bestOverallScore = s;
                bestRoll = r;
                bestToken = tok;
            }
        }
    }

    if (!bestToken) {
        return { rolled: 6, chosenToken: null };
    }
    return { rolled: bestRoll, chosenToken: bestToken };
}

function rollStandardDiceAndToken(allPlayers, player) {
    const rolled = Math.floor(Math.random() * 6) + 1;
    const movable = (player.tokens || []).filter(t => isLudoTokenMovableServer(t, rolled));
    if (movable.length === 0) {
        return { rolled, chosenToken: null };
    }
    let bestToken = movable[0];
    let bestScore = -Infinity;
    for (const tok of movable) {
        const s = scoreBotMoveForToken(allPlayers, player, tok, rolled);
        if (s > bestScore) {
            bestScore = s;
            bestToken = tok;
        }
    }
    return { rolled, chosenToken: bestToken };
}

function isPlayerOfflineFromSocket(userId) {
    if (!userId) return true;
    const cleanId = String(userId).trim();
    if (!/^\d+$/.test(cleanId)) return true;
    return !onlineRealUsers.some(u => String(u.userId).trim() === cleanId);
}

function ensureTurnDeadlineForActivePlayer() {
    if (ludoLiveState.status !== 'playing') return;
    if (!Array.isArray(ludoLiveState.players) || ludoLiveState.players.length === 0) return;
    const idx = ludoLiveState.turnIndex % ludoLiveState.players.length;
    const p = ludoLiveState.players[idx];
    if (!p) return;

    if (!ludoLiveState.turnDeadlineAt || ludoLiveState.turnDeadlineAt <= 0) {
        ludoLiveState.turnDeadlineAt = Date.now() + LUDO_TURN_WINDOW_MS;
    }
}

function buildRotatedPlayersFromQueueAndCurrent(currentPlayers, queuedReal) {
    const cleanQueue = Array.isArray(queuedReal) ? queuedReal : [];
    const activeReal = (Array.isArray(currentPlayers) ? currentPlayers : [])
        .filter(p => p && p.isReal && !isPlayerOfflineFromSocket(p.userId) && p.wantContinueNextRound !== false);

    const pendingAsReal = cleanQueue.map((q, idx) => ({
        userId: String(q.userId),
        name: q.name || q.shortName || 'ተጫዋች',
        username: q.username || q.shortName || q.name || 'ተጫዋች',
        shortName: q.shortName || q.name || 'ተጫዋች',
        color: q.color || LUDO_SEAT_COLORS[idx % 4],
        isReal: true,
        isHardBot: false,
        autoPilot: false,
        timeoutCycles: 0,
        wantContinueNextRound: true,
        tokens: makeFreshLudoTokens()
    }));

    const usedColors = new Set(pendingAsReal.map(p => p.color));
    const keptReal = activeReal
        .filter(p => !usedColors.has(p.color) && !pendingAsReal.some(pr => pr.userId === String(p.userId)))
        .map(p => ({ ...p, tokens: makeFreshLudoTokens(), lastDice: 5, timeoutCycles: 0, wantContinueNextRound: true }));

    const combinedReal = [...pendingAsReal, ...keptReal].slice(0, 4);
    return buildServerLudoRoster(combinedReal, [], null);
}

function scheduleNextServerLudoMatch() {
    if (ludoNextRoundTimer) {
        clearTimeout(ludoNextRoundTimer);
        ludoNextRoundTimer = null;
    }
    ludoNextRoundTimer = setTimeout(() => {
        ludoNextRoundTimer = null;
        const nextProfile = getNextLudoRoundProfile();
        const queuedReal = Array.isArray(ludoLiveState.pendingQueue) ? ludoLiveState.pendingQueue : [];
        const nextPlayers = buildRotatedPlayersFromQueueAndCurrent(ludoLiveState.players, queuedReal);

        if (nextPlayers.length === 0) {
            ludoLiveState = {
                ...ludoLiveState,
                version: (Number(ludoLiveState.version) || 1) + 1,
                roundId: nextProfile.roundId,
                dicePercents: nextProfile.dicePercents,
                matchId: null,
                status: 'waiting_selection',
                players: [],
                realPlayersCount: 0,
                turnIndex: 0,
                turnDeadlineAt: null,
                winner: null,
                pendingQueue: [],
                updatedAt: Date.now()
            };
        } else {
            ludoLiveState = {
                ...ludoLiveState,
                version: (Number(ludoLiveState.version) || 1) + 1,
                roundId: nextProfile.roundId,
                dicePercents: nextProfile.dicePercents,
                matchId: 'M-' + Date.now(),
                status: 'playing',
                players: nextPlayers,
                realPlayersCount: nextPlayers.filter(p => p && p.isReal).length,
                turnIndex: 0,
                turnDeadlineAt: Date.now() + LUDO_TURN_WINDOW_MS,
                lastDice: 6,
                awaitingMove: false,
                winner: null,
                pendingQueue: [],
                updatedAt: Date.now()
            };
        }

        broadcastLudoStateToAll(true);
    }, LUDO_RESTART_DELAY_MS);
}

async function stepServerLudoSimulation() {
    if (ludoServerEngineBusy) return;
    if (!ludoLiveState) return;

    if (ludoLiveState.status === 'finished') {
        if (!ludoNextRoundTimer) {
            scheduleNextServerLudoMatch();
        }
        return;
    }

    if (ludoLiveState.status !== 'playing') return;
    if (!Array.isArray(ludoLiveState.players) || ludoLiveState.players.length === 0) return;

    const now = Date.now();
    const activeIdx = ludoLiveState.turnIndex % ludoLiveState.players.length;
    const activePlayer = ludoLiveState.players[activeIdx];
    if (!activePlayer) return;

    ensureTurnDeadlineForActivePlayer();

    const isOfflineReal = activePlayer.isReal && isPlayerOfflineFromSocket(activePlayer.userId);
    const cycles = Number(activePlayer.timeoutCycles) || 0;
    const deadlinePassed = Boolean(ludoLiveState.turnDeadlineAt && now >= Number(ludoLiveState.turnDeadlineAt));

    if (!activePlayer.isHardBot) {
        if (activePlayer.autoPilot || cycles >= 2) {
            activePlayer.autoPilot = true;
            if (cycles < 2) activePlayer.timeoutCycles = 2;
        } else if (deadlinePassed) {
            const nextCycles = cycles + 1;
            activePlayer.timeoutCycles = nextCycles;
            if (nextCycles >= 2) {
                activePlayer.autoPilot = true;
            }
            ludoLiveState.turnDeadlineAt = now + (nextCycles >= 2 ? LUDO_AUTO_TICK_MS : LUDO_TURN_WINDOW_MS);
            ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
            broadcastLudoStateToAll(true);
        } else {
            return;
        }
    }

    const isInAutoLoop = Boolean(activePlayer.isHardBot) ||
        (activePlayer.isReal && (Boolean(activePlayer.autoPilot) || (Number(activePlayer.timeoutCycles) || 0) >= 2 || isOfflineReal));

    if (!isInAutoLoop) return;

    ludoServerEngineBusy = true;
    try {
        const { rolled, chosenToken } = activePlayer.isHardBot
            ? rollUnbeatableBotDiceAndToken(ludoLiveState.players, activePlayer)
            : rollStandardDiceAndToken(ludoLiveState.players, activePlayer);

        ludoLiveState.lastDice = rolled;
        activePlayer.lastDice = rolled;

        let reachedCrown = false;
        let capturedOpponent = false;

        if (chosenToken) {
            if (chosenToken.progress === -1 && rolled === 6) {
                chosenToken.progress = 0;
            } else if (chosenToken.progress >= 0) {
                const nextProg = Math.min(LUDO_GOAL_STEP, chosenToken.progress + rolled);
                chosenToken.progress = nextProg;
                capturedOpponent = applyLudoCaptures(ludoLiveState.players, activePlayer, nextProg);
                if (capturedOpponent) {
                    ludoLiveState.lastCaptureAt = Date.now();
                }
            }
            reachedCrown = chosenToken.progress === LUDO_GOAL_STEP;
        }

        const allFinished = Array.isArray(activePlayer.tokens) &&
            activePlayer.tokens.every(t => t.progress >= LUDO_GOAL_STEP);

        if (allFinished) {
            const potWon = Math.floor(ludoLiveState.players.length * LUDO_ENTRY_FEE * LUDO_WIN_POT_RATIO);
            ludoLiveState.status = 'finished';
            ludoLiveState.awaitingMove = false;
            ludoLiveState.turnDeadlineAt = null;
            ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
            ludoLiveState.winner = {
                ...activePlayer,
                shortName: activePlayer.isHardBot ? 'አጫዋች' : activePlayer.shortName,
                prize: potWon
            };

            if (activePlayer.isReal && /^\d+$/.test(String(activePlayer.userId || '').trim())) {
                const wId = String(activePlayer.userId).trim();
                const updatedBal = await adjustWalletBalance(
                    wId,
                    potWon,
                    'prize_win',
                    ludoLiveState.matchId || ludoLiveState.roundId,
                    `Ludo win (AUTO: ${activePlayer.autoPilot ? 'yes' : 'no'})`
                );
                const wSock = findActiveSocketForUser(wId);
                if (wSock) {
                    wSock.emit('updateBalance', { balance: updatedBal });
                }
                io.emit('ludoBalanceUpdated', { userId: wId, balance: updatedBal });
            }

            broadcastLudoStateToAll(true);
            scheduleNextServerLudoMatch();
            return;
        }

        if (rolled !== 6 && !reachedCrown && !capturedOpponent) {
            const nextIdx = (activeIdx + 1) % ludoLiveState.players.length;
            ludoLiveState.turnIndex = nextIdx;
            const nextP = ludoLiveState.players[nextIdx];
            if (nextP && nextP.isReal && !nextP.autoPilot && (Number(nextP.timeoutCycles) || 0) < 2) {
                nextP.turnDeadlineAt = Date.now() + LUDO_TURN_WINDOW_MS;
                ludoLiveState.turnDeadlineAt = nextP.turnDeadlineAt;
            } else {
                ludoLiveState.turnDeadlineAt = Date.now() + LUDO_AUTO_TICK_MS;
            }
        } else {
            ludoLiveState.turnDeadlineAt = Date.now() + LUDO_AUTO_TICK_MS;
        }

        ludoLiveState.awaitingMove = false;
        ludoLiveState.realPlayersCount = ludoLiveState.players.filter(p => p && p.isReal).length;
        ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;

        broadcastLudoStateToAll(true);
    } finally {
        ludoServerEngineBusy = false;
    }
}

function startServerLudoLoop() {
    if (ludoServerEngineInterval) clearInterval(ludoServerEngineInterval);
    ludoServerEngineInterval = setInterval(() => {
        stepServerLudoSimulation().catch(() => {});
    }, 1000);
}

startServerLudoLoop();

function runWithUserWalletLock(userId, taskFn) {
    const key = String(userId || '').trim();
    if (!key) return Promise.resolve().then(taskFn);

    const prev = userWalletLocks.get(key) || Promise.resolve();
    const next = prev
        .catch(() => {})
        .then(() => taskFn());

    const cleanup = next.finally(() => {
        if (userWalletLocks.get(key) === cleanup) {
            userWalletLocks.delete(key);
        }
    });

    userWalletLocks.set(key, cleanup);
    return next;
}

function normalizePositiveAmount(rawAmount) {
    const num = Number(rawAmount);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Number(num.toFixed(2));
}

function rawNonNegativeNumber(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return 0;
    return Number(num.toFixed(2));
}

function isAdminId(candidateId) {
    if (!candidateId) return false;
    return ADMIN_CHAT_IDS.includes(String(candidateId).trim());
}

const registeredUserSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    createdAt: { type: Date, default: Date.now }
});

const RegisteredUser = mongoose.models.RegisteredUser || mongoose.model('RegisteredUser', registeredUserSchema);

const userWalletSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    balance: { type: Number, default: 0 },
    updatedAt: { type: Date, default: Date.now }
});

const UserWallet = mongoose.models.UserWallet || mongoose.model('UserWallet', userWalletSchema);

const walletTransactionSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    type: { type: String, required: true, index: true },
    delta: { type: Number, required: true },
    balanceBefore: { type: Number, required: true },
    balanceAfter: { type: Number, required: true },
    referenceId: { type: String, default: null },
    note: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now, index: true }
});

const WalletTransaction = mongoose.models.WalletTransaction || mongoose.model('WalletTransaction', walletTransactionSchema);

const financialRequestSchema = new mongoose.Schema({
    requestId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    chatId: { type: String, default: null },
    username: { type: String, default: 'ተጫዋች' },
    phone: { type: String, default: null },
    type: { type: String, required: true },
    amount: { type: Number, required: true },
    receiptText: { type: String, default: null },
    hasReceiptImage: { type: Boolean, default: false },
    socketId: { type: String, default: null },
    requestTimeStr: { type: String, default: '' },
    status: { type: String, default: 'pending', index: true },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});

const FinancialRequest = mongoose.models.FinancialRequest || mongoose.model('FinancialRequest', financialRequestSchema);

const welcomeBonusClaimedSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    claimedAt: { type: Date, default: Date.now }
});

const WelcomeBonusClaimed = mongoose.models.WelcomeBonusClaimed || mongoose.model('WelcomeBonusClaimed', welcomeBonusClaimedSchema);
const MONGODB_URI = process.env.MONGODB_URI;

async function recordWalletTransaction({ userId, type, delta, balanceBefore, balanceAfter, referenceId = null, note = '' }) {
    const cleanId = String(userId || '').trim();
    if (!cleanId) return;

    const cleanDelta = Number((Number(delta) || 0).toFixed(2));
    const cleanBefore = Number((Number(balanceBefore) || 0).toFixed(2));
    const cleanAfter = Number((Number(balanceAfter) || 0).toFixed(2));

    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await WalletTransaction.create({
                userId: cleanId,
                type: String(type || 'adjustment'),
                delta: cleanDelta,
                balanceBefore: cleanBefore,
                balanceAfter: cleanAfter,
                referenceId: referenceId ? String(referenceId) : null,
                note: String(note || '')
            });
        } catch (e) {}
    }
}

async function saveFinancialRequestToDb(reqObj) {
    if (!reqObj || !reqObj.requestId) return;
    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await FinancialRequest.updateOne(
                { requestId: String(reqObj.requestId) },
                {
                    $setOnInsert: {
                        requestId: String(reqObj.requestId),
                        userId: String(reqObj.userId),
                        chatId: reqObj.chatId ? String(reqObj.chatId) : null,
                        username: reqObj.username || 'ተጫዋች',
                        phone: reqObj.phone || null,
                        type: String(reqObj.type || 'deposit'),
                        amount: Number(reqObj.amount) || 0,
                        receiptText: reqObj.receiptText || null,
                        hasReceiptImage: Boolean(reqObj.hasReceiptImage),
                        socketId: reqObj.socketId || null,
                        requestTimeStr: reqObj.requestTimeStr || '',
                        status: reqObj.status || 'pending',
                        createdAt: new Date(reqObj.timestamp || Date.now())
                    }
                },
                { upsert: true }
            );
        } catch (e) {}
    }
}

async function updateFinancialRequestStatusInDb(requestId, status, reviewedBy = null) {
    if (!requestId) return;
    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await FinancialRequest.updateOne(
                { requestId: String(requestId) },
                {
                    $set: {
                        status: String(status),
                        reviewedBy: reviewedBy ? String(reviewedBy) : null,
                        reviewedAt: new Date()
                    }
                }
            );
        } catch (e) {}
    }
}

async function loadPendingFinancialRequestsFromDb() {
    if (!MONGODB_URI || mongoose.connection.readyState !== 1) return;
    try {
        const cutoff = new Date(Date.now() - 86400000);
        const docs = await FinancialRequest.find({
            status: 'pending',
            createdAt: { $gte: cutoff }
        }).lean();

        docs.forEach(doc => {
            if (doc && doc.requestId && !pendingRequests[doc.requestId]) {
                pendingRequests[doc.requestId] = {
                    userId: String(doc.userId),
                    chatId: doc.chatId ? String(doc.chatId) : String(doc.userId),
                    type: doc.type,
                    amount: Number(doc.amount) || 0,
                    username: doc.username || 'ተጫዋች',
                    socketId: doc.socketId || null,
                    timestamp: doc.createdAt ? new Date(doc.createdAt).getTime() : Date.now(),
                    requestTimeStr: doc.requestTimeStr || '',
                    status: doc.status || 'pending'
                };
            }
        });
    } catch (e) {}
}

async function markWelcomeBonusClaimed(userId) {
    if (!userId) return;
    const cleanId = String(userId).trim();
    if (!cleanId) return;

    claimedWelcomeBonusUsers.add(cleanId);

    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await WelcomeBonusClaimed.updateOne(
                { userId: cleanId },
                { $setOnInsert: { userId: cleanId, claimedAt: new Date() } },
                { upsert: true }
            );
        } catch (e) {}
    }
}

async function loadClaimedWelcomeBonusUsersFromDb() {
    if (!MONGODB_URI || mongoose.connection.readyState !== 1) return;
    try {
        const docs = await WelcomeBonusClaimed.find({}, { userId: 1, _id: 0 }).lean();
        docs.forEach(d => {
            if (d && d.userId) {
                claimedWelcomeBonusUsers.add(String(d.userId).trim());
            }
        });
    } catch (e) {}
}

async function saveWalletToDb(userId, balance) {
    if (!userId) return;
    const cleanId = String(userId).trim();
    if (!cleanId) return;
    const cleanBal = Number((Number(balance) || 0).toFixed(2));

    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await UserWallet.updateOne(
                { userId: cleanId },
                { $set: { balance: cleanBal, updatedAt: new Date() } },
                { upsert: true }
            );
        } catch (e) {}
    }
}

async function ensureUserWalletInMemory(cleanUserId) {
    if (userWallets[cleanUserId] === undefined) {
        userWallets[cleanUserId] = 0;
        if (MONGODB_URI && mongoose.connection.readyState === 1) {
            try {
                const doc = await UserWallet.findOne({ userId: cleanUserId }, { balance: 1, _id: 0 }).lean();
                if (doc && Number.isFinite(Number(doc.balance)) && Number(doc.balance) >= 0) {
                    userWallets[cleanUserId] = Number(Number(doc.balance).toFixed(2));
                } else {
                    await saveWalletToDb(cleanUserId, 0);
                }
            } catch (e) {}
        }
    }
    return Number((userWallets[cleanUserId] || 0).toFixed(2));
}

async function setWalletBalance(userId, newBalance, txType = 'set_balance', referenceId = null, note = '') {
    if (!userId) return 0;
    const cleanId = String(userId).trim();
    const prevBal = Number((userWallets[cleanId] || 0).toFixed(2));
    const cleanBal = Number(Math.max(0, Number(newBalance) || 0).toFixed(2));
    const delta = Number((cleanBal - prevBal).toFixed(2));

    userWallets[cleanId] = cleanBal;
    await saveWalletToDb(cleanId, cleanBal);
    if (delta !== 0) {
        await recordWalletTransaction({
            userId: cleanId,
            type: txType,
            delta,
            balanceBefore: prevBal,
            balanceAfter: cleanBal,
            referenceId,
            note
        });
    }
    return cleanBal;
}

async function adjustWalletBalance(userId, deltaAmount, txType = 'adjustment', referenceId = null, note = '') {
    const cleanId = String(userId || '').trim();
    if (!cleanId) return 0;
    return runWithUserWalletLock(cleanId, async () => {
        const currentBal = await ensureUserWalletInMemory(cleanId);
        const delta = Number((Number(deltaAmount) || 0).toFixed(2));
        const nextBal = Number(Math.max(0, currentBal + delta).toFixed(2));
        const actualDelta = Number((nextBal - currentBal).toFixed(2));

        userWallets[cleanId] = nextBal;
        await saveWalletToDb(cleanId, nextBal);
        if (actualDelta !== 0) {
            await recordWalletTransaction({
                userId: cleanId,
                type: txType,
                delta: actualDelta,
                balanceBefore: currentBal,
                balanceAfter: nextBal,
                referenceId,
                note
            });
        }
        return nextBal;
    });
}

async function debitWalletBalanceIfSufficient(userId, debitAmount, txType = 'debit', referenceId = null, note = '') {
    const cleanId = String(userId || '').trim();
    const amount = normalizePositiveAmount(debitAmount);
    if (!cleanId || amount === null) {
        return { ok: false, balance: Number((userWallets[cleanId] || 0).toFixed(2)) };
    }
    return runWithUserWalletLock(cleanId, async () => {
        const currentBal = await ensureUserWalletInMemory(cleanId);
        if (currentBal < amount) {
            return { ok: false, balance: currentBal };
        }
        const nextBal = Number((currentBal - amount).toFixed(2));
        userWallets[cleanId] = nextBal;
        await saveWalletToDb(cleanId, nextBal);
        await recordWalletTransaction({
            userId: cleanId,
            type: txType,
            delta: -amount,
            balanceBefore: currentBal,
            balanceAfter: nextBal,
            referenceId,
            note
        });
        return { ok: true, balance: nextBal };
    });
}

async function processSharedGameWalletAction({ userId, game, actionType, amount, betAmount, winAmount }) {
    const cleanUserId = String(userId || '').trim();
    const cleanGame = String(game || 'game').toLowerCase().trim();

    if (!/^\d+$/.test(cleanUserId)) {
        return { ok: false, message: "⚠️ ትክክለኛ የተጠቃሚ ID አልተገኘም!" };
    }

    return runWithUserWalletLock(cleanUserId, async () => {
        const currentBal = await ensureUserWalletInMemory(cleanUserId);
        let nextBal = currentBal;

        if (actionType === 'debit') {
            const debitAmt = normalizePositiveAmount(amount);
            if (debitAmt === null) return { ok: false, balance: currentBal, message: "⚠️ ትክክለኛ የብር መጠን ያስገቡ!" };
            if (currentBal < debitAmt) {
                return { ok: false, balance: currentBal, message: "⚠️ በቂ ቀሪ ሂሳብ የለዎትም!" };
            }
            nextBal = Number((currentBal - debitAmt).toFixed(2));
            userWallets[cleanUserId] = nextBal;
            await saveWalletToDb(cleanUserId, nextBal);
            await recordWalletTransaction({
                userId: cleanUserId,
                type: `${cleanGame}_debit`,
                delta: -debitAmt,
                balanceBefore: currentBal,
                balanceAfter: nextBal,
                referenceId: null,
                note: `${cleanGame} entry/debit`
            });
        } else if (actionType === 'credit') {
            const creditAmt = normalizePositiveAmount(amount);
            if (creditAmt === null) return { ok: false, balance: currentBal, message: "⚠️ ትክክለኛ የብር መጠን ያስገቡ!" };
            nextBal = Number((currentBal + creditAmt).toFixed(2));
            userWallets[cleanUserId] = nextBal;
            await saveWalletToDb(cleanUserId, nextBal);
            await recordWalletTransaction({
                userId: cleanUserId,
                type: `${cleanGame}_credit`,
                delta: creditAmt,
                balanceBefore: currentBal,
                balanceAfter: nextBal,
                referenceId: null,
                note: `${cleanGame} prize/credit`
            });
        } else if (actionType === 'slot_spin') {
            const spinBet = normalizePositiveAmount(betAmount);
            const spinWin = rawNonNegativeNumber(winAmount);
            if (spinBet === null) return { ok: false, balance: currentBal, message: "⚠️ ትክክለኛ የስፒን መጠን ያስገቡ!" };
            if (currentBal < spinBet) {
                return { ok: false, balance: currentBal, message: "⚠️ በቂ ቀሪ ሂሳብ የለዎትም!" };
            }
            nextBal = Number((currentBal - spinBet + spinWin).toFixed(2));
            userWallets[cleanUserId] = nextBal;
            await saveWalletToDb(cleanUserId, nextBal);
        } else {
            return { ok: false, balance: currentBal, message: "⚠️ ያልታወቀ የዋሌት እርምጃ!" };
        }

        return {
            ok: true,
            game: cleanGame,
            userId: cleanUserId,
            balance: nextBal
        };
    });
}

async function loadWalletsFromDb() {
    if (!MONGODB_URI || mongoose.connection.readyState !== 1) return;
    try {
        const walletDocs = await UserWallet.find({}, { userId: 1, balance: 1, _id: 0 }).lean();
        walletDocs.forEach(w => {
            if (w && w.userId) {
                const cleanId = String(w.userId).trim();
                if (userWalletLocks.has(cleanId)) return;
                const parsedBal = Number(w.balance);
                if (Number.isFinite(parsedBal) && parsedBal >= 0) {
                    const cleanDbBal = Number(parsedBal.toFixed(2));
                    if (userWallets[cleanId] === undefined || cleanDbBal > 0) {
                        userWallets[cleanId] = cleanDbBal;
                    }
                }
            }
        });
    } catch (e) {}
}

if (MONGODB_URI) {
    mongoose.connect(MONGODB_URI)
        .then(async () => {
            console.log("✅ Connected to MongoDB Atlas");
            const docs = await RegisteredUser.find({}, { userId: 1, _id: 0 }).lean();
            docs.forEach(d => {
                if (d.userId) allRegisteredUsers.add(String(d.userId));
            });
            await loadWalletsFromDb();
            await loadClaimedWelcomeBonusUsersFromDb();
            await loadPendingFinancialRequestsFromDb();
        })
        .catch(err => console.error("❌ MongoDB connection error:", err.message));
}

async function addUserToDbAndSet(rawId) {
    if (!rawId) return;
    const cleanId = String(rawId).trim();
    if (!/^\d+$/.test(cleanId)) return;

    allRegisteredUsers.add(cleanId);

    if (MONGODB_URI && mongoose.connection.readyState === 1) {
        try {
            await RegisteredUser.updateOne(
                { userId: cleanId },
                { $setOnInsert: { userId: cleanId } },
                { upsert: true }
            );
        } catch (e) {}
    }
}

const userReferrers = {};
const referralEarnings = {};
const userLastRequestTimeMap = {};

let isDepositLocked = false;
let isWithdrawLocked = false;
let isFinishingRound = false;
let roundCounter = 1;

function generateDateSeedRoundId() {
    const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const yy = String(now.getUTCFullYear()).slice(-2);
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const dateSeed = `${yy}${mm}${dd}`;

    const seq = String(roundCounter++).padStart(3, '0');
    const randomPart = Math.floor(100 + Math.random() * 900);

    return `${dateSeed}-${seq}${randomPart}`;
}

const configFilePath = path.join(__dirname, 'telebirr_config.json');
let telebirrConfig = {
    phone: "0940272544",
    name: "Abel"
};

if (fs.existsSync(configFilePath)) {
    try {
        let savedConfig = JSON.parse(fs.readFileSync(configFilePath, 'utf8'));
        if (savedConfig.phone) telebirrConfig.phone = savedConfig.phone;
        if (savedConfig.name) telebirrConfig.name = savedConfig.name;
    } catch (e) {}
}

function saveTelebirrConfigToDisk() {
    try {
        fs.writeFileSync(configFilePath, JSON.stringify(telebirrConfig, null, 2));
    } catch (e) {}
}

const botConfigFilePath = path.join(__dirname, 'bot_config.json');
let botConfig = {
    minBots: 7,
    maxBots: 370
};

if (fs.existsSync(botConfigFilePath)) {
    try {
        let savedBotConfig = JSON.parse(fs.readFileSync(botConfigFilePath, 'utf8'));
        if (savedBotConfig.minBots !== undefined) botConfig.minBots = Number(savedBotConfig.minBots);
        if (savedBotConfig.maxBots !== undefined) botConfig.maxBots = Number(savedBotConfig.maxBots);
    } catch (e) {}
}

function saveBotConfigToDisk() {
    try {
        fs.writeFileSync(botConfigFilePath, JSON.stringify(botConfig, null, 2));
    } catch (e) {}
}

const baseNumberFlowSequence = [
    12, 14, 16, 18, 20, 15, 17, 14, 19, 20, 18, 16, 15, 17, 19, 18, 20, 17, 16, 18,
    16, 14, 18, 20, 22, 24, 17, 18, 16, 18, 19, 11, 10, 20, 19, 18, 21, 20, 16, 21,
    19, 18, 20, 16, 19, 18, 16, 17, 16, 20, 19, 16, 18, 20, 17, 19, 18, 16, 19, 22,
    21, 17, 19, 18, 16, 17, 18, 16, 20, 19, 18, 18, 20, 19, 18, 19, 16, 17, 17, 20,
    18, 13
];
let sequenceIndex = 0;

const ETHIOPIAN_BOT_NAMES = [
  "Frezer Astatke", "Melaku Tamrat", "Helen Hilu", "Nati Bonga", "Elias Tilahun",
  "Amina", "Babi Netsanet", "Tesema", "ኪራ", "ፍሬ",
  "ዬናስ", "Mente", "ሉጫ", "Ashu_Ashu", "ዜናዊ",
  "ሞላ", "Ethopia", "Devo", "እናትዋ_ጎንደር", "Wubshet",
  "Kofita", "Yonatan", "Benzema", "Dawit", "Indriyas",
  "Abule", "Haland", "Fofana", "Ruhama", "Kerem",
  "Musema", "Muse", "Zewdu", "ቀኑማ", "Mesay Tesfaye",
  "Yezid A Harun", "Boru Note", "Bayisa Dame2", "Abdii Abdur", "Girma Abdeta",
  "Hi", "Darara Regasa", "Hana", "Bishaw Baburi", "Isayas Shantara Badacha",
  "yeshiwerk", "Firomsa Abdisa", "Dhaba Caalaa", "Jemal Haji", "Åb€ł",
  "Jaki Cheru", "Israel Tamiru", "@PŘÖMÎŞË1", "adugna Hamsalu", "Sanyii Gazzuu",
  "Kiyyaa Geetaachoo", "Lata Begna", "Sabkee Alemu", "@I&M", "Bikila Etana",
  "Yide Tese", "Fowzen فوزان", "Redo", "Hyab", "Typing......",
  "ARTER", "Ifa Ebisa", "Betta", "Jl Seenaa Laammii", "Bilo Fufa",
  "Abire", "Kiya Aju", "Qaan..... Shurubee", "56506", "Bachu Tolera",
  "Sinaf 😍😍", "Abdallaa Zeenuu", "Ayyoo Biiftuu Ayyoo", "Si Is...", "Obsi Obsi",
  "ጋሻውን እንዳይለ", "Kawo Rabo", "Dani", "Aaron Pa...", "JIIRAA HUNDDA BACHAA",
  "Lalisaa Birinaa", "wabii Dirribaa", "Man United", "Kidane Nagesa", "Bereket Birhanu",
  "Mona Roba", "BORU MAKO", "Bariso Elema", "Isak Sara", "Ayyu",
  "Mif", "Ama", "Gudisa H", "Wandita✌️", "Kee Kiyyaa",
  "Biruke", "Sibo", "Êebba mooti👑", "Mr. Sir", "Soliyana",
  "Metadel Mesay", "Besu fkad", "kenu😌", "Milki Firaol", "Henok G",
  "Meti Abdisa", "bebaw", "ማርታ", "asrat00", "በላይ",
  "kesho", "አብይ", "hamud", "ali ali", "aste19",
  "nati47", "kida7k", "ማርቆስ", "natinati", "goshu",
  "gadeion", "አሰፋ", "aster asta", "yonasjo", "temesgen19",
  "የኔ", "ቤላ", "Dawit Mohamed", "ጥላሁን", "sani",
  "Babi", "eyobeyob", "0947151407", "halal", "Netsanet",
  "ebrahim ebra", "Henok", "sami Getachew", "Pnp", "Anwar",
  "Naughty By nature", "Ñãtåñ......", "Online", "kali", "Mohammedsani Sulitan",
  "Wubamlak Belste", "Lina Habtamu", "Nimo", "ፈ-ሺ", "Šà¥¢ø Qü€€ñ",
  "Beki", "syf", "Xo", "Time Of", "§mrĕţ",
  "L F U", "sosi", "Mawlati_ahmed", "Megdi", "Sittina",
  "Ibro", "Cr7", "Frew", "Quarezma", "ስንታየሁ",
  "Dibora", "Osmhen", "Chala", "Surafel", "Abela_man",
  "Zehara", "Worku", "Fiyorina", "Kirra", "Bilal",
  "Huzefa_jimma_jøey", "Pilatos", "Merlin", "Osmehin", "Denver",
  "Belew", "Jilalu", "Gizachew Kassahun", "bereket dagne", "Mesfin",
  "ሞለፍን ኔትስት ገበየሁ", "Birukte#🦋", "ንስር", "🦋Meklit🦋", "Abel x",
  "Farhewot Yashtla", "🅖ⓞⓞⓓ🌹", "YO", "እያሱ", "Goyta Miraw ጣምራው",
  "0919091129", "Gdg", "Mohammed_tesema", "Lai", "Sintayehu Getachew",
  "Pipo Kassa", "ገብርኤል አባቴ", "Yohannes Ng", "Gech man", "Devido ✝",
  "Seydou Kamite", "Mamush Kasim Mucaa Kakuuuu", "Robel_tullu", "Aman yi", "Ahmed Basher",
  "Wenda last King", "Abonesh Kinfu", "Lij yalfex jinka 🫅", "Big Boss 💪", "Firde Nigus",
  "ANIE X YUKKI", "Girum Edeshawu", "Bini Teketele", "Abdella Mohammed Ebrahim", "Asbada Abubakar",
  "Ebrahim Ebrahim", "Abdu Shekna", "Abdujalil Ahmed Detolale", "Mugabe_abate", "urjii 🥷",
  "Amoo", "Assistant 2", "Anu 28", "ማኅበል", "Yd",
  "Girmay Nigus", "Yohannes", "H 5", "አበነህ 💕💕💕", "Tolosa",
  "Kejelcha Mamo", "Ashagre", "Ed", "Gedefaw Aseffa", "D 7",
  "Getachew", "Tamirat Girma", "Ashenafi", "Dada", "Demsash",
  "ድር ድር", "አፒው", "Ahadi Ahemed", "skat mamaniyø", "tamirat",
  "kasu", "PPP😋69", "Ad la", "Astu Bast", "getesh aresenal",
  "WALEX JOSEF", "Habet", "♠[$]♠", "Ratum yasın", "ˋHEER X MUSICˎ",
  "Alemayehu Tesema", "habtu moges", "‖꧁Tame꧂‖", "Alexs Kebede", "Dagna King",
  "Haileyesus_Geremew", "Chicken Road", "nal", "Wase", "Y@imam",
  "Current thing", "Wizzy", "weyn Ter", "Tedi", "Tame 😍",
  "Fenaan_Fenaan", "Barbaadi", "Fire Tesfaye", "Samii", "Tesfaye_Asnake",
  "Teg_0920", "Mitiku57 Kibatu", "yohannes online", "Melkamnew", "L14",
  "Terryson Cruzman", "Teddy", "kefle birhane", "Abushi 💀💀", "Yonase Tesema",
  "Mulugeta Fantahun", "Kifle Møk", "Pro max", "Nscros", "የማርያም",
  "አቤል", "Tloya", "ተሜ", "bakle", "ናቲና",
  "Dj", "wanaw", "Falcon", "Ermias_99", "Solomon",
  "Bethel_M", "Miki_Bingo", "Hanna", "Natnael", "Kidist",
  "Bereket", "Samson_tefera", "Yordanos", "Feven_A", "Henok_Z",
  "Meron", "Rediet", "Abel_kassu", "Tsion", "Brook",
  "Lidya", "Michael", "Nahom", "Rut_K", "Robel",
  "Tigist", "Biniyam", "Kalkidan", "Ephrem", "Rahel",
  "Yonas", "Semhar", "አበበ", "መርየም", "ጌታቸው",
  "ሰሎሞን", "መሳይ", "ዮሐንስ", "አንዋር", "ፈቀደ", "ምህረት",
  "ተስፋዬ", "አንለይ", "ፍቅሩ", "እዮብ", "አማኑኤል",
  "ኤልያስ", "ብርሃኑ", "ታደሰ", "መኮንን", "ጌታነህ",
  "ሰለሞን", "አበራ", "ተክሌ", "መላኩ", "አምሳሉ",
  "በለጠ", "ተፈራ", "እንዳለ", "ኃይሌ", "በቀለ",
  "ደሳለኝ", "መሰለ", "አለሙ", "ተገኝ", "ከበደ"
];

const WINNING_LINES_ALL = [
    [0,1,2,3,4], [5,6,7,8,9], [10,11,12,13,14], [15,16,17,18,19], [20,21,22,23,24],
    [0,5,10,15,20], [1,6,11,16,21], [2,7,12,17,22], [3,8,13,18,23], [4,9,14,19,24],
    [0,6,12,18,24], [4,8,12,16,20],
    [0,4,20,24]
];

const MAX_ALLOWED_HITS_PER_LINE = 3;
const MAX_STANDARD_BOT_CALLS = 24;
const EMPTY_CARD_GRACE_MS = 3500;
const BOT_TICK_INTERVAL_MS = 2000;
const TEN_PERCENT_FLICKER_RATIO = 0.10;
const MULTI_BOT_WIN_CHANCE = 0.20;

function getRandomBotNames(count) {
    let shuffled = [...ETHIOPIAN_BOT_NAMES].sort(() => 0.5 - Math.random());
    return shuffled.slice(0, count);
}

let globalRoom = {
    roundId: generateDateSeedRoundId(),
    gameActive: false,
    calledNumbers: [],
    gameStartTime: Date.now() + 60000,
    emptyCardGraceUntil: 0,
    playersCount: 140,
    lockedRoundPlayersCount: null,
    lockedRoundPrize: null,
    takenCards: [],
    botTakenCards: [],
    playerRoundCards: {},
    playerTemporaryCards: {},
    lastCalledNumber: null,
    targetWinCallCount: 12,
    forcedWinningCardNums: [],
    allowRealWinnerThisRound: false
};

let forcedNextWinner = null;
let enableOnlyRealUsersMode = false;
let onlineRealUsers = [];
let pendingRequests = {};
let offlineApprovedQueue = {};
let gameInterval = null;
let numberCallInterval = null;
let winGraceTimeout = null;
let connectedRealPlayers = [];

function findActiveSocketForUser(userId, preferredSocketId = null) {
    if (preferredSocketId) {
        const directSocket = io.sockets.sockets.get(preferredSocketId);
        if (directSocket) return directSocket;
    }
    const cleanId = String(userId || '').trim();
    if (!cleanId) return null;
    const matched = onlineRealUsers.find(u => String(u.userId).trim() === cleanId);
    if (!matched) return null;
    return io.sockets.sockets.get(matched.socketId) || null;
}

function getUserRoundCardsForCurrentRound(userId) {
    const cleanId = String(userId || '').trim();
    if (!cleanId) return [];
    const collected = new Set();
    Object.values(globalRoom.playerRoundCards).forEach(entry => {
        if (entry && String(entry.userId || '').trim() === cleanId && Array.isArray(entry.cards)) {
            entry.cards.forEach(c => collected.add(Number(c)));
        }
    });
    return Array.from(collected);
}

function rebindUserRoundCardsToSocket(userId, newSocketId, fallbackUsername = null) {
    const cleanId = String(userId || '').trim();
    if (!cleanId || !newSocketId) return [];

    const collectedCards = new Set();
    let resolvedUsername = fallbackUsername || 'ተጫዋች';

    Object.entries(globalRoom.playerRoundCards).forEach(([oldSocketId, entry]) => {
        if (!entry) return;
        if (String(entry.userId || '').trim() === cleanId) {
            if (Array.isArray(entry.cards)) {
                entry.cards.forEach(c => collectedCards.add(Number(c)));
            }
            if (entry.username) resolvedUsername = entry.username;
            if (oldSocketId !== newSocketId) {
                delete globalRoom.playerRoundCards[oldSocketId];
            }
        }
    });

    if (collectedCards.size > 0) {
        globalRoom.playerRoundCards[newSocketId] = {
            cards: Array.from(collectedCards),
            username: resolvedUsername,
            userId: cleanId
        };
    }

    return Array.from(collectedCards);
}

function buildSyncStateForSocket(socket) {
    const boundUserId = socket && socket.data ? socket.data.userId : null;
    const myRoundCards = boundUserId ? getUserRoundCardsForCurrentRound(boundUserId) : [];
    return {
        ...globalRoom,
        myRoundCards
    };
}

function getAdminSettingsSnapshot() {
    const activePlayersCount = globalRoom.gameActive && globalRoom.lockedRoundPlayersCount !== null
        ? globalRoom.lockedRoundPlayersCount
        : globalRoom.playersCount;
    const activePrize = globalRoom.gameActive && globalRoom.lockedRoundPrize !== null
        ? globalRoom.lockedRoundPrize
        : Math.floor((activePlayersCount * 10) * 0.90);

    return {
        roundId: globalRoom.roundId,
        gameActive: globalRoom.gameActive,
        playersCount: activePlayersCount,
        prize: activePrize,
        calledCount: globalRoom.calledNumbers.length,
        botConfig: { ...botConfig },
        telebirrConfig: { ...telebirrConfig },
        isDepositLocked,
        isWithdrawLocked,
        enableOnlyRealUsersMode,
        forcedNextWinner,
        onlineRealUsersCount: onlineRealUsers.length
    };
}

function getCartelaNumbers(cardNum) {
    let cardNumbersByCol = { B: [], I: [], N: [], G: [], O: [] };
    let colRanges = { B: [1, 15], I: [16, 30], N: [31, 45], G: [46, 60], O: [61, 75] };
    let cols = ['B', 'I', 'N', 'G', 'O'];

    cols.forEach((col, colIdx) => {
        let range = colRanges[col];
        let pool = [];
        for (let n = range[0]; n <= range[1]; n++) pool.push(n);

        let seed = (cardNum * 7919) + (colIdx * 104729);
        for (let i = pool.length - 1; i > 0; i--) {
            seed = (seed * 9301 + 49297) % 233280;
            let rnd = seed / 233280;
            let j = Math.floor(rnd * (i + 1));
            let temp = pool[i]; pool[i] = pool[j]; pool[j] = temp;
        }
        cardNumbersByCol[col] = pool.slice(0, 5);
    });

    let flatList = [];
    for (let r = 0; r < 5; r++) {
        cols.forEach(col => {
            if (r === 2 && col === 'N') flatList.push("FREE");
            else flatList.push(cardNumbersByCol[col][r]);
        });
    }
    return flatList;
}

function getWinningMatchedIndices(winningCardNumbers, calledNumbers) {
    if (!calledNumbers || calledNumbers.length === 0) return null;

    let grid2D = [];
    let cleanCalled = calledNumbers.map(n => Number(n));

    for (let r = 0; r < 5; r++) {
        let row = [];
        for (let c = 0; c < 5; c++) {
            let idx = r * 5 + c;
            let val = winningCardNumbers[idx];
            let isHit = (val === "FREE" || cleanCalled.includes(Number(val)));
            row.push({ idx, isHit, val });
        }
        grid2D.push(row);
    }

    for (let r = 0; r < 5; r++) {
        if (grid2D[r].every(cell => cell.isHit)) {
            return grid2D[r].map(cell => cell.idx);
        }
    }

    for (let c = 0; c < 5; c++) {
        let colHits = true;
        let colCells = [];
        for (let r = 0; r < 5; r++) {
            colCells.push(grid2D[r][c]);
            if (!grid2D[r][c].isHit) colHits = false;
        }
        if (colHits) {
            return colCells.map(cell => cell.idx);
        }
    }

    let diag1Hits = true, diag2Hits = true;
    let diag1Cells = [], diag2Cells = [];
    for (let i = 0; i < 5; i++) {
        diag1Cells.push(grid2D[i][i]);
        diag2Cells.push(grid2D[i][4 - i]);
        if (!grid2D[i][i].isHit) diag1Hits = false;
        if (!grid2D[i][4 - i].isHit) diag2Hits = false;
    }
    if (diag1Hits) return diag1Cells.map(cell => cell.idx);
    if (diag2Hits) return diag2Cells.map(cell => cell.idx);

    if (grid2D[0][0].isHit && grid2D[0][4].isHit && grid2D[4][0].isHit && grid2D[4][4].isHit) {
        return [0, 4, 20, 24];
    }

    return null;
}

function getAllRealUserRoundCards() {
    let cardsByUserOrSocket = new Map();

    Object.entries(globalRoom.playerRoundCards).forEach(([socketId, pData]) => {
        if (!pData || !Array.isArray(pData.cards) || pData.cards.length === 0) return;
        let key = pData.userId ? `uid_${String(pData.userId)}` : `sid_${socketId}`;
        let existing = cardsByUserOrSocket.get(key) || new Set();
        pData.cards.forEach(c => existing.add(Number(c)));
        cardsByUserOrSocket.set(key, existing);
    });

    let allCardNums = [];
    cardsByUserOrSocket.forEach(cardSet => {
        cardSet.forEach(c => allCardNums.push(c));
    });
    return allCardNums;
}

function isSafeNumberForRealUsersInBotMode(testNum, currentCalledNumbers) {
    let candidateCalled = [...currentCalledNumbers.map(n => Number(n)), Number(testNum)];
    let realCards = getAllRealUserRoundCards();

    for (let cNum of realCards) {
        let cardList = getCartelaNumbers(cNum);

        for (let line of WINNING_LINES_ALL) {
            let hitCount = 0;
            for (let idx of line) {
                let cellVal = cardList[idx];
                if (cellVal === "FREE" || candidateCalled.includes(Number(cellVal))) {
                    hitCount++;
                }
            }

            if (hitCount >= line.length || hitCount > MAX_ALLOWED_HITS_PER_LINE) {
                return false;
            }
        }
    }

    return true;
}

function announceRandomBotAndFinishRound(preferredCardNum = null, preferredPattern = null) {
    let randomBotName = getRandomBotNames(1)[0];
    let botCardNum = preferredCardNum || (Math.floor(Math.random() * 450) + 1);
    let botCardList = getCartelaNumbers(botCardNum);
    let lineToShow = preferredPattern || WINNING_LINES_ALL[Math.floor(Math.random() * WINNING_LINES_ALL.length)];
    let matched = getWinningMatchedIndices(botCardList, globalRoom.calledNumbers) || lineToShow;

    announceWinnersAndFinish([{
        username: randomBotName,
        socketId: null,
        userId: null,
        isBot: true,
        cardNum: botCardNum,
        matched: matched
    }]);
}

let lastSmoothCount = 95;

function getRealisticBotsCount(realCount, isGameActive = false) {
    if (enableOnlyRealUsersMode) return 0;

    let minB = Number(botConfig.minBots) || 30;
    let maxB = Number(botConfig.maxBots) || 221;
    if (minB > maxB) { let tmp = minB; minB = maxB; maxB = tmp; }

    const now = new Date();
    let utcHours = now.getUTCHours();
    let ethiopianHour = (utcHours + 3) % 24;
    let targetBase = Math.floor((minB + maxB) / 2);

    if (ethiopianHour >= 6 && ethiopianHour < 12) {
        targetBase = minB + Math.floor(Math.random() * Math.max(1, (maxB - minB) * 0.3));
    } else if (ethiopianHour >= 12 && ethiopianHour < 19) {
        let progress = (ethiopianHour - 12) / 7;
        targetBase = Math.floor(minB + (progress * (maxB - minB) * 0.6));
    } else if (ethiopianHour >= 19 || ethiopianHour < 3) {
        targetBase = Math.floor(minB + ((maxB - minB) * 0.7) + Math.random() * Math.max(1, (maxB - minB) * 0.3));
    } else {
        targetBase = minB + Math.floor(Math.random() * Math.max(1, (maxB - minB) * 0.4));
    }

    if (isGameActive) {
        return lastSmoothCount;
    }

    let step = Math.floor(Math.random() * 2) + 1;
    if (lastSmoothCount < targetBase) {
        lastSmoothCount += step;
        if (lastSmoothCount > targetBase) lastSmoothCount = targetBase;
    } else if (lastSmoothCount > targetBase) {
        lastSmoothCount -= step;
        if (lastSmoothCount < targetBase) lastSmoothCount = targetBase;
    } else {
        let minorDelta = (Math.random() < 0.5 ? 1 : -1);
        lastSmoothCount += minorDelta;
    }

    if (lastSmoothCount < minB) lastSmoothCount = minB;
    if (lastSmoothCount > maxB) lastSmoothCount = maxB;

    return lastSmoothCount;
}

function isInEmptyCardGracePeriod() {
    return !globalRoom.gameActive && Date.now() < (globalRoom.emptyCardGraceUntil || 0);
}

function getRealTakenCardSet() {
    let realTakenSet = new Set();
    Object.values(globalRoom.playerRoundCards).forEach(p => {
        if (p && Array.isArray(p.cards)) p.cards.forEach(c => realTakenSet.add(Number(c)));
    });
    Object.values(globalRoom.playerTemporaryCards).forEach(cards => {
        if (Array.isArray(cards)) cards.forEach(c => realTakenSet.add(Number(c)));
    });
    return realTakenSet;
}

function pickAvailableCardNumber(excludedSet) {
    let available = [];
    for (let i = 1; i <= 500; i++) {
        if (!excludedSet.has(i)) available.push(i);
    }
    if (available.length === 0) return null;
    let randIdx = Math.floor(Math.random() * available.length);
    return available[randIdx];
}

function getCountdownProgressRatio() {
    let remainingMs = Math.max(0, (globalRoom.gameStartTime || (Date.now() + 60000)) - Date.now());
    let totalCountdownMs = 60000;
    let elapsedRatio = 1 - Math.min(1, remainingMs / totalCountdownMs);
    return Math.max(0.08, Math.min(1, elapsedRatio));
}

function syncBotCardsToPlayersCount(allowGradualStep = false) {
    if (enableOnlyRealUsersMode || isInEmptyCardGracePeriod()) {
        globalRoom.botTakenCards = [];
        return;
    }

    let realTakenSet = getRealTakenCardSet();
    globalRoom.botTakenCards = Array.from(new Set(
        globalRoom.botTakenCards.map(Number).filter(c => c >= 1 && c <= 500 && !realTakenSet.has(c))
    ));

    let currentPlayersTotal = Math.min(500, Math.max(realTakenSet.size, Number(globalRoom.playersCount) || 0));
    let progressRatio = getCountdownProgressRatio();
    let desiredTotalCards = Math.min(
        500,
        Math.max(realTakenSet.size, Math.round(currentPlayersTotal * progressRatio))
    );
    let desiredBotCards = Math.max(0, desiredTotalCards - realTakenSet.size);

    if (globalRoom.botTakenCards.length > desiredBotCards) {
        let excess = globalRoom.botTakenCards.length - desiredBotCards;
        let trimCount = allowGradualStep ? Math.max(1, Math.ceil(excess * 0.35)) : excess;
        for (let i = 0; i < trimCount && globalRoom.botTakenCards.length > desiredBotCards; i++) {
            let dropIdx = Math.floor(Math.random() * globalRoom.botTakenCards.length);
            globalRoom.botTakenCards.splice(dropIdx, 1);
        }
    }

    if (desiredBotCards <= 0) {
        globalRoom.botTakenCards = [];
        return;
    }

    if (globalRoom.botTakenCards.length === 0) {
        let initialSeedCount = Math.min(
            desiredBotCards,
            Math.max(4, Math.min(25, Math.ceil(desiredBotCards * 0.2)))
        );
        for (let i = 0; i < initialSeedCount; i++) {
            let takenNow = new Set([...realTakenSet, ...globalRoom.botTakenCards]);
            let picked = pickAvailableCardNumber(takenNow);
            if (picked !== null) globalRoom.botTakenCards.push(picked);
        }
        return;
    }

    if (allowGradualStep) {
        let remainingTicks = Math.max(1, Math.ceil(Math.max(0, (globalRoom.gameStartTime || Date.now()) - Date.now()) / BOT_TICK_INTERVAL_MS));

        if (globalRoom.botTakenCards.length < desiredBotCards) {
            let gap = desiredBotCards - globalRoom.botTakenCards.length;
            let paceStep = Math.max(2, Math.ceil(gap / Math.min(remainingTicks, 6)));
            let jitter = Math.floor(Math.random() * 4);
            let stepAdd = Math.min(gap, paceStep + jitter);

            for (let i = 0; i < stepAdd; i++) {
                let takenNow = new Set([...realTakenSet, ...globalRoom.botTakenCards]);
                let picked = pickAvailableCardNumber(takenNow);
                if (picked !== null) globalRoom.botTakenCards.push(picked);
            }
        }

        let tenPercentWindowSize = Math.max(1, Math.round(globalRoom.botTakenCards.length * TEN_PERCENT_FLICKER_RATIO));
        if (globalRoom.botTakenCards.length > 2 && Math.random() < 0.75) {
            let swapCount = Math.min(tenPercentWindowSize, Math.max(1, Math.ceil(tenPercentWindowSize * 0.25)));
            for (let s = 0; s < swapCount; s++) {
                if (globalRoom.botTakenCards.length <= 1) break;
                let windowStart = Math.max(0, globalRoom.botTakenCards.length - tenPercentWindowSize);
                let removeIdx = windowStart + Math.floor(Math.random() * (globalRoom.botTakenCards.length - windowStart));
                globalRoom.botTakenCards.splice(removeIdx, 1);

                let takenNow = new Set([...realTakenSet, ...globalRoom.botTakenCards]);
                let replacement = pickAvailableCardNumber(takenNow);
                if (replacement !== null) {
                    globalRoom.botTakenCards.push(replacement);
                }
            }
        }
    }
}

function updateRoomPlayersAndPot(forceBroadcast = true) {
    if (globalRoom.gameActive && globalRoom.lockedRoundPlayersCount !== null) {
        globalRoom.playersCount = globalRoom.lockedRoundPlayersCount;
        if (forceBroadcast) {
            io.emit('updatePlayersCount', {
                roundId: globalRoom.roundId,
                playersCount: globalRoom.playersCount,
                prize: globalRoom.lockedRoundPrize,
                locked: true
            });
        }
        return;
    }

    let realCount = connectedRealPlayers.length;
    let activeRealEntries = Object.entries(globalRoom.playerRoundCards).filter(([sId, data]) => data.cards && data.cards.length > 0);

    let uniqueRealCardsCount = 0;
    activeRealEntries.forEach(([sId, data]) => {
        if (data.cards) uniqueRealCardsCount += data.cards.length;
    });

    if (enableOnlyRealUsersMode) {
        globalRoom.playersCount = uniqueRealCardsCount > 0 ? uniqueRealCardsCount : activeRealEntries.length;
        if (globalRoom.playersCount === 0) globalRoom.playersCount = realCount > 0 ? realCount : 1;
    } else {
        let currentBotsCount = getRealisticBotsCount(realCount, false);
        globalRoom.playersCount = Math.min(500, Math.max(1, currentBotsCount + uniqueRealCardsCount));
    }

    let currentPrize = Math.floor((globalRoom.playersCount * 10) * 0.90);

    if (forceBroadcast) {
        io.emit('updatePlayersCount', {
            roundId: globalRoom.roundId,
            playersCount: globalRoom.playersCount,
            prize: currentPrize,
            locked: false
        });
        refreshTakenCardsList(false);
    }
}

setInterval(() => {
    if (!globalRoom.gameActive) {
        updateRoomPlayersAndPot(true);
    }
}, 4000);

function refreshTakenCardsList(allowGradualStep = false) {
    if (isInEmptyCardGracePeriod()) {
        globalRoom.botTakenCards = [];
        globalRoom.takenCards = [];
        io.emit('updateTakenCards', []);
        return;
    }

    syncBotCardsToPlayersCount(allowGradualStep);

    let allTaken = [...globalRoom.botTakenCards];
    Object.values(globalRoom.playerRoundCards).forEach(p => {
        if (p && Array.isArray(p.cards)) allTaken.push(...p.cards.map(Number));
    });
    Object.values(globalRoom.playerTemporaryCards).forEach(cards => {
        if (Array.isArray(cards)) allTaken.push(...cards.map(Number));
    });
    globalRoom.takenCards = Array.from(new Set(allTaken));
    io.emit('updateTakenCards', globalRoom.takenCards);
}

function simulateBotCardSelections() {
    if (globalRoom.gameActive || enableOnlyRealUsersMode || isInEmptyCardGracePeriod()) return;
    refreshTakenCardsList(true);
}

setInterval(simulateBotCardSelections, BOT_TICK_INTERVAL_MS);

async function sendWinnerNotificationToAdmin(winnerNamesStr, cardNum, prizePerWinner, isRealUser, playersCountForRound) {
    if (!TELEGRAM_BOT_TOKEN || !ADMIN_CHAT_IDS.length || !isRealUser) return;
    let message = `🏆 *AZ BINGO - 👤 አሸናፊ(ዎች)*\n\n🎉 አሸናፊዎች: *${winnerNamesStr}*\n🔢 ዋና ካርድ ቁጥር: \`#${cardNum}\`\n💰 የተሸለመው የድርሻ ብር (ለእያንዳንዱ): *${prizePerWinner} ብር*\n👥 ተጫዋቾች ብዛት: ${playersCountForRound}`;

    for (let adminChatId of ADMIN_CHAT_IDS) {
        try {
            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                chat_id: adminChatId, text: message, parse_mode: 'Markdown'
            });
        } catch (error) {}
    }
}

async function announceWinnersAndFinish(winnersDataList) {
    if (!globalRoom.gameActive || isFinishingRound) return;
    isFinishingRound = true;

    try {
        globalRoom.gameActive = false;

        if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
        if (winGraceTimeout) { clearTimeout(winGraceTimeout); winGraceTimeout = null; }

        let sanitizedWinners = Array.isArray(winnersDataList) ? [...winnersDataList] : [];

        if (!enableOnlyRealUsersMode && !globalRoom.allowRealWinnerThisRound) {
            sanitizedWinners = sanitizedWinners.filter(w => w.isBot === true);
            if (sanitizedWinners.length === 0) {
                let fallbackBotName = getRandomBotNames(1)[0];
                let fallbackCard = Math.floor(Math.random() * 450) + 1;
                let fallbackCardList = getCartelaNumbers(fallbackCard);
                let fallbackLine = WINNING_LINES_ALL[Math.floor(Math.random() * WINNING_LINES_ALL.length)];
                sanitizedWinners.push({
                    username: fallbackBotName,
                    socketId: null,
                    userId: null,
                    isBot: true,
                    cardNum: fallbackCard,
                    matched: getWinningMatchedIndices(fallbackCardList, globalRoom.calledNumbers) || fallbackLine
                });
            }
        }

        let primaryWinner = sanitizedWinners[0];
        let primaryCardNum = primaryWinner.cardNum;
        let matchedIndices = primaryWinner.matched;
        let winnerNamesStr = sanitizedWinners.map(w => w.username).join(', ');
        let winnersCount = sanitizedWinners.length;

        let roundPlayersCount = globalRoom.lockedRoundPlayersCount || globalRoom.playersCount || 1;
        let roundTotalPrize = globalRoom.lockedRoundPrize !== null
            ? globalRoom.lockedRoundPrize
            : Math.floor((roundPlayersCount * 10) * 0.90);
        let prizePerWinner = Math.floor(roundTotalPrize / winnersCount);
        let hasRealWinner = sanitizedWinners.some(w => !w.isBot);

        for (let w of sanitizedWinners) {
            if (!w.isBot && w.userId) {
                const cleanWId = String(w.userId).trim();
                const updatedWBal = await adjustWalletBalance(
                    cleanWId,
                    prizePerWinner,
                    'prize_win',
                    globalRoom.roundId,
                    `Bingo win (card #${w.cardNum})`
                );
                const targetSocket = findActiveSocketForUser(cleanWId, w.socketId);
                if (targetSocket) {
                    targetSocket.emit('rewardPrize', { prize: prizePerWinner, balance: updatedWBal });
                }
            }
        }

        sendWinnerNotificationToAdmin(winnerNamesStr, primaryCardNum, prizePerWinner, hasRealWinner, roundPlayersCount);

        const realWinnerSocketId = sanitizedWinners.find(w => !w.isBot)?.socketId || null;

        io.emit('bingoWinner', {
            roundId: globalRoom.roundId,
            username: winnerNamesStr,
            userId: realWinnerSocketId,
            cardNum: primaryCardNum,
            prize: prizePerWinner,
            calledNumbers: globalRoom.calledNumbers,
            matchedIndices: matchedIndices,
            winnersCount: winnersCount,
            playersCount: roundPlayersCount
        });

        setTimeout(() => { endRoundAndRestart(); }, 6000);
    } catch (err) {
        isFinishingRound = false;
        endRoundAndRestart();
    }
}

function startMainGameLoop() {
    if (gameInterval) clearInterval(gameInterval);
    globalRoom.gameStartTime = Date.now() + 60000;

    gameInterval = setInterval(() => {
        let timeLeft = globalRoom.gameStartTime - Date.now();

        if (timeLeft <= 0 && !globalRoom.gameActive && !isFinishingRound) {
            globalRoom.gameActive = true;
            globalRoom.emptyCardGraceUntil = 0;
            globalRoom.calledNumbers = [];
            globalRoom.lastCalledNumber = null;

            updateRoomPlayersAndPot(false);
            let startPlayersCount = Math.max(1, Number(globalRoom.playersCount) || 1);
            let startTotalPrize = Math.floor((startPlayersCount * 10) * 0.90);

            globalRoom.lockedRoundPlayersCount = startPlayersCount;
            globalRoom.lockedRoundPrize = startTotalPrize;
            globalRoom.playersCount = startPlayersCount;

            io.emit('updatePlayersCount', {
                roundId: globalRoom.roundId,
                playersCount: globalRoom.lockedRoundPlayersCount,
                prize: globalRoom.lockedRoundPrize,
                locked: true
            });

            let activeRealEntries = Object.entries(globalRoom.playerRoundCards).filter(([socketId, data]) => data.cards && data.cards.length > 0);
            let currentWinnerType = forcedNextWinner;
            forcedNextWinner = null;

            if (enableOnlyRealUsersMode) {
                globalRoom.allowRealWinnerThisRound = true;
                let availableNumbers = Array.from({ length: 75 }, (_, i) => i + 1);
                availableNumbers.sort(() => 0.5 - Math.random());

                io.emit('gameStarted', {
                    roundId: globalRoom.roundId,
                    calledNumbers: [],
                    playersCount: globalRoom.lockedRoundPlayersCount,
                    prize: globalRoom.lockedRoundPrize
                });
                io.emit('gameStartedBroadcast', {
                    roundId: globalRoom.roundId,
                    calledNumbers: [],
                    playersCount: globalRoom.lockedRoundPlayersCount,
                    prize: globalRoom.lockedRoundPrize
                });

                if (numberCallInterval) clearInterval(numberCallInterval);

                numberCallInterval = setInterval(() => {
                    if (!globalRoom.gameActive || isFinishingRound) {
                        if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                        return;
                    }

                    if (availableNumbers.length === 0 || globalRoom.calledNumbers.length >= 75) {
                        if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                        setTimeout(() => { endRoundAndRestart(); }, 3000);
                        return;
                    }

                    let calledNum = availableNumbers.shift();
                    globalRoom.calledNumbers.push(Number(calledNum));
                    globalRoom.lastCalledNumber = Number(calledNum);

                    io.emit('numberCalled', {
                        roundId: globalRoom.roundId,
                        number: Number(calledNum),
                        calledNumbers: globalRoom.calledNumbers
                    });
                    io.emit('numberCalledBroadcast', Number(calledNum));

                    let winningWinnersList = [];
                    Object.entries(globalRoom.playerRoundCards).forEach(([socketId, pData]) => {
                        if (pData && pData.cards) {
                            pData.cards.forEach(cNum => {
                                let cList = getCartelaNumbers(cNum);
                                let matched = getWinningMatchedIndices(cList, globalRoom.calledNumbers);
                                if (matched) {
                                    winningWinnersList.push({
                                        username: pData.username || 'ተጫዋች',
                                        socketId: socketId,
                                        userId: pData.userId,
                                        isBot: false,
                                        cardNum: cNum,
                                        matched: matched
                                    });
                                }
                            });
                        }
                    });

                    if (winningWinnersList.length > 0) {
                        if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                        winGraceTimeout = setTimeout(() => {
                            announceWinnersAndFinish(winningWinnersList);
                        }, 6000);
                    }

                }, 5500);

                return;
            }

            let winningUsernamesArr = [];
            let winningSocketData = [];
            let winnersCount = 1;
            let winningCardNums = [];

            let targetRealCount = 0;
            let explicitRealForced = (
                currentWinnerType === 'only_real_users' ||
                currentWinnerType === 'random_real' ||
                currentWinnerType === 'random_3_real' ||
                currentWinnerType === 'multi_real_3' ||
                currentWinnerType === 'real_user' ||
                currentWinnerType === 'single_real'
            );

            globalRoom.allowRealWinnerThisRound = Boolean(explicitRealForced && activeRealEntries.length > 0);

            if (explicitRealForced && activeRealEntries.length > 0) {
                if ((currentWinnerType && (currentWinnerType.includes('3') || currentWinnerType === 'multi_real_3' || currentWinnerType === 'random_3_real')) && activeRealEntries.length >= 3) {
                    targetRealCount = 3;
                    winnersCount = 3;
                } else {
                    targetRealCount = 1;
                    winnersCount = 1;
                }
            } else if (!explicitRealForced && Math.random() < MULTI_BOT_WIN_CHANCE) {
                winnersCount = Math.random() < 0.5 ? 2 : 3;
            }

            if (targetRealCount > 0 && activeRealEntries.length > 0) {
                let shuffledReal = [...activeRealEntries].sort(() => 0.5 - Math.random());
                let chosenReal = shuffledReal.slice(0, targetRealCount);
                chosenReal.forEach(item => {
                    winningUsernamesArr.push(item[1].username);
                    winningSocketData.push({ socketId: item[0], userId: item[1].userId, isBot: false });
                    winningCardNums.push(item[1].cards && item[1].cards.length > 0 ? item[1].cards[0] : Math.floor(Math.random() * 450) + 1);
                });
            }

            let neededBotCount = Math.max(0, winnersCount - winningUsernamesArr.length);
            let chosenBotNames = neededBotCount > 0 ? getRandomBotNames(neededBotCount) : [];

            while (winningUsernamesArr.length < winnersCount) {
                let bName = chosenBotNames.shift() || getRandomBotNames(1)[0];
                winningUsernamesArr.push(bName);
                winningSocketData.push({ socketId: null, userId: null, isBot: true });
                winningCardNums.push(Math.floor(Math.random() * 450) + 1);
            }

            winnersCount = winningUsernamesArr.length > 0 ? winningUsernamesArr.length : 1;
            globalRoom.forcedWinningCardNums = winningCardNums;

            let targetCallCount = Math.max(6, baseNumberFlowSequence[sequenceIndex]);
            sequenceIndex = (sequenceIndex + 1) % baseNumberFlowSequence.length;

            let possiblePatterns = [...WINNING_LINES_ALL];
            let sharedPattern = possiblePatterns[Math.floor(Math.random() * possiblePatterns.length)];

            let primaryCardList = getCartelaNumbers(winningCardNums[0]);
            let primaryPatternNumbers = sharedPattern
                .map(idx => primaryCardList[idx])
                .filter(n => n !== "FREE")
                .map(n => Number(n));

            let shuffledPatternNums = [...primaryPatternNumbers].sort(() => 0.5 - Math.random());
            let finalWinningBall = shuffledPatternNums.pop();
            let earlyPatternBalls = shuffledPatternNums;

            let availableNumbers = Array.from({ length: 75 }, (_, i) => i + 1);
            availableNumbers.sort(() => 0.5 - Math.random());

            availableNumbers = availableNumbers.filter(n => !primaryPatternNumbers.includes(n));

            let totalPreCalls = Math.min(MAX_STANDARD_BOT_CALLS, Math.max(earlyPatternBalls.length, targetCallCount - 1));
            let preCallSchedule = new Array(totalPreCalls).fill(null);

            let slotIndices = Array.from({ length: totalPreCalls }, (_, i) => i).sort(() => 0.5 - Math.random());
            earlyPatternBalls.forEach((ball, i) => {
                if (i < slotIndices.length) {
                    preCallSchedule[slotIndices[i]] = ball;
                }
            });

            io.emit('gameStarted', {
                roundId: globalRoom.roundId,
                calledNumbers: [],
                playersCount: globalRoom.lockedRoundPlayersCount,
                prize: globalRoom.lockedRoundPrize
            });
            io.emit('gameStartedBroadcast', {
                roundId: globalRoom.roundId,
                calledNumbers: [],
                playersCount: globalRoom.lockedRoundPlayersCount,
                prize: globalRoom.lockedRoundPrize
            });

            if (numberCallInterval) clearInterval(numberCallInterval);

            let callStep = 0;

            numberCallInterval = setInterval(() => {
                if (!globalRoom.gameActive || isFinishingRound) {
                    if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                    return;
                }

                let calledNum;

                if (callStep < totalPreCalls) {
                    let candidatePreBall = preCallSchedule[callStep];
                    if (
                        candidatePreBall !== null &&
                        (globalRoom.allowRealWinnerThisRound || isSafeNumberForRealUsersInBotMode(candidatePreBall, globalRoom.calledNumbers))
                    ) {
                        calledNum = candidatePreBall;
                    } else {
                        let safeIndex = availableNumbers.findIndex(testNum => {
                            if (globalRoom.allowRealWinnerThisRound) return true;
                            return isSafeNumberForRealUsersInBotMode(testNum, globalRoom.calledNumbers);
                        });

                        if (safeIndex !== -1) {
                            calledNum = availableNumbers.splice(safeIndex, 1)[0];
                        } else if (globalRoom.allowRealWinnerThisRound) {
                            calledNum = availableNumbers.shift();
                        } else {
                            if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                            announceRandomBotAndFinishRound(winningCardNums[0], sharedPattern);
                            return;
                        }
                    }
                    callStep++;

                    if (calledNum !== undefined && !globalRoom.calledNumbers.includes(Number(calledNum))) {
                        globalRoom.calledNumbers.push(Number(calledNum));
                        globalRoom.lastCalledNumber = Number(calledNum);

                        io.emit('numberCalled', {
                            roundId: globalRoom.roundId,
                            number: Number(calledNum),
                            calledNumbers: globalRoom.calledNumbers
                        });
                        io.emit('numberCalledBroadcast', Number(calledNum));
                    }
                    return;
                }

                if (callStep === totalPreCalls) {
                    callStep++;

                    if (
                        !globalRoom.allowRealWinnerThisRound &&
                        finalWinningBall !== undefined &&
                        !isSafeNumberForRealUsersInBotMode(finalWinningBall, globalRoom.calledNumbers)
                    ) {
                        if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
                        announceRandomBotAndFinishRound(winningCardNums[0], sharedPattern);
                        return;
                    }

                    calledNum = finalWinningBall;

                    if (calledNum !== undefined && !globalRoom.calledNumbers.includes(Number(calledNum))) {
                        globalRoom.calledNumbers.push(Number(calledNum));
                        globalRoom.lastCalledNumber = Number(calledNum);

                        io.emit('numberCalled', {
                            roundId: globalRoom.roundId,
                            number: Number(calledNum),
                            calledNumbers: globalRoom.calledNumbers
                        });
                        io.emit('numberCalledBroadcast', Number(calledNum));
                    }

                    if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }

                    winGraceTimeout = setTimeout(() => {
                        if (!globalRoom.gameActive || isFinishingRound) return;

                        let finalWinnersList = winningSocketData.map((item, idx) => {
                            let cNum = winningCardNums[idx];
                            let cList = getCartelaNumbers(cNum);
                            let matched = getWinningMatchedIndices(cList, globalRoom.calledNumbers) || sharedPattern;
                            return {
                                username: winningUsernamesArr[idx],
                                socketId: item.socketId,
                                userId: item.userId,
                                isBot: item.isBot,
                                cardNum: cNum,
                                matched: matched
                            };
                        });

                        announceWinnersAndFinish(finalWinnersList);
                    }, 6000);
                }

            }, 5500);
        }
    }, 1000);
}

function endRoundAndRestart() {
    if (numberCallInterval) { clearInterval(numberCallInterval); numberCallInterval = null; }
    if (winGraceTimeout) { clearTimeout(winGraceTimeout); winGraceTimeout = null; }

    globalRoom.roundId = generateDateSeedRoundId();

    globalRoom.gameActive = false;
    isFinishingRound = false;
    globalRoom.allowRealWinnerThisRound = false;
    globalRoom.lockedRoundPlayersCount = null;
    globalRoom.lockedRoundPrize = null;
    globalRoom.calledNumbers = [];
    globalRoom.lastCalledNumber = null;

    globalRoom.playerRoundCards = {};
    globalRoom.playerTemporaryCards = {};
    globalRoom.botTakenCards = [];
    globalRoom.takenCards = [];
    globalRoom.emptyCardGraceUntil = Date.now() + EMPTY_CARD_GRACE_MS;

    globalRoom.gameStartTime = Date.now() + 60000;
    globalRoom.forcedWinningCardNums = [];

    io.emit('roundEnded', { roundId: globalRoom.roundId, nextGameIn: 60000 });
    io.emit('gameEndedBroadcast', { roundId: globalRoom.roundId, nextGameIn: 60000 });
    refreshTakenCardsList(false);
    updateRoomPlayersAndPot(true);

    setTimeout(() => {
        if (!globalRoom.gameActive && !isFinishingRound) {
            refreshTakenCardsList(true);
            updateRoomPlayersAndPot(true);
        }
    }, EMPTY_CARD_GRACE_MS + 50);
}

startMainGameLoop();

let telegramOffset = 0;
async function pollTelegramUpdates() {
    if (!TELEGRAM_BOT_TOKEN) return;
    let nextDelayMs = 1000;
    try {
        let response = await axios.get(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates`, {
            params: { offset: telegramOffset, timeout: 30 }
        });
        if (response.data && response.data.ok) {
            let updates = response.data.result;
            for (let update of updates) {
                telegramOffset = update.update_id + 1;

                let nowTs = Date.now();
                Object.keys(pendingRequests).forEach(k => {
                    if (nowTs - pendingRequests[k].timestamp > 86400000) {
                        delete pendingRequests[k];
                    }
                });

                if (update.message && update.message.text) {
                    let msgText = update.message.text.trim();
                    let senderChatId = String(update.message.chat.id);
                    await addUserToDbAndSet(senderChatId);

                    if (isAdminId(senderChatId)) {
                        let parts = msgText.split(' ');
                        let cmd = parts[0].toLowerCase();
                        let targetUserId = parts[1] ? String(parts[1]).trim() : null;

                        if (cmd === '/settelebirr' && parts[1]) {
                            let newPhone = parts[1];
                            let newName = parts.slice(2).join(' ') || telebirrConfig.name;

                            telebirrConfig.phone = newPhone;
                            telebirrConfig.name = newName;

                            saveTelebirrConfigToDisk();
                            io.emit('telebirrConfigUpdated', telebirrConfig);

                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                chat_id: senderChatId,
                                text: `✅ የቴሌብር ቁጥር በተሳካ ሁኔታ ተቀይሯል!\n📱 ቁጥር: \`${newPhone}\`\n👤 ስም: *${newName}*`,
                                parse_mode: 'Markdown'
                            }).catch(() => {});
                        }

                        if ((cmd === '/bonus20' || cmd === '/bonus50') && targetUserId) {
                            let bonusAmount = cmd === '/bonus20' ? 20 : 50;

                            let updatedBal = await adjustWalletBalance(
                                targetUserId,
                                bonusAmount,
                                'admin_bonus',
                                null,
                                `Bot command ${cmd}`
                            );

                            let bonusPayload = {
                                type: 'bonus',
                                amount: bonusAmount,
                                adjustedAmount: bonusAmount,
                                balance: updatedBal
                            };

                            let targetSocket = findActiveSocketForUser(targetUserId);
                            if (targetSocket) {
                                targetSocket.emit('financialApproved', bonusPayload);

                                for (let adminChatId of ADMIN_CHAT_IDS) {
                                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                        chat_id: adminChatId,
                                        text: `✅ በተሳካ ሁኔታ ለዩዘር ID: \`${targetUserId}\` የ **${bonusAmount} ብር** ቦነስ ተልኳል!`,
                                        parse_mode: 'Markdown'
                                    }).catch(() => {});
                                }
                            } else {
                                if (!offlineApprovedQueue[targetUserId]) {
                                    offlineApprovedQueue[targetUserId] = [];
                                }
                                offlineApprovedQueue[targetUserId].push(bonusPayload);

                                for (let adminChatId of ADMIN_CHAT_IDS) {
                                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                        chat_id: adminChatId,
                                        text: `📌 ዩዘር ID: \`${targetUserId}\` ኦንላይን አይደለም። አፕ ሲከፍት ቦነሱ በራስ-ሰር አካውንቱ ላይ ይገባል!`,
                                        parse_mode: 'Markdown'
                                    }).catch(() => {});
                                }
                            }
                        }
                    } else {
                        if (msgText.startsWith('/start')) {
                            let startParts = msgText.split(' ');
                            if (startParts.length > 1) {
                                let refId = startParts[1].trim();
                                let newUserId = senderChatId;
                                if (refId && refId !== newUserId && !userReferrers[newUserId]) {
                                    userReferrers[newUserId] = refId;
                                }
                            }
                        }
                    }
                }

                if (update.callback_query) {
                    let callbackQuery = update.callback_query;
                    let actorId = callbackQuery.from && callbackQuery.from.id ? String(callbackQuery.from.id) : null;
                    let data = callbackQuery.data || '';
                    let chatId = callbackQuery.message.chat.id;
                    let messageId = callbackQuery.message.message_id;

                    if (!isAdminId(actorId) && !isAdminId(chatId)) {
                        try {
                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
                                callback_query_id: callbackQuery.id,
                                text: "⛔ ይህንን እርምጃ ለመፈጸም የአድሚን ፈቃድ የለዎትም!",
                                show_alert: true
                            });
                        } catch (e) {}
                        continue;
                    }

                    let parts = data.split('_');
                    let action = parts[0];
                    let requestId = parts.slice(1).join('_');
                    let reqData = pendingRequests[requestId];

                    if (!reqData) {
                        try {
                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
                                callback_query_id: callbackQuery.id,
                                text: "⚠️ ይህ ጥያቄ አስቀድሞ በሌላ አድሚን ጸድቋል ወይም ተሰርዟል!",
                                show_alert: true
                            });
                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
                                chat_id: chatId,
                                message_id: messageId,
                                reply_markup: { inline_keyboard: [] }
                            });
                        } catch (e) {}
                        continue;
                    }

                    delete pendingRequests[requestId];

                    const cleanTargetUserId = String(reqData.userId).trim();
                    let targetSocket = findActiveSocketForUser(cleanTargetUserId, reqData.socketId);
                    let reqType = String(reqData.type || 'deposit').toLowerCase().trim();
                    let rawAmount = Number(reqData.amount) || 0;
                    let finalAmountForClient = (reqType === 'withdraw' || reqType === 'withdrawal') ? -Math.abs(rawAmount) : Math.abs(rawAmount);

                    if (action === 'app') {
                        await updateFinancialRequestStatusInDb(requestId, 'approved', actorId || chatId);
                        let resultingBal = Number((userWallets[cleanTargetUserId] || 0).toFixed(2));

                        if (reqType === 'deposit' || reqType === 'bonus') {
                            const txTypeName = reqType === 'bonus' ? 'admin_bonus' : 'deposit';
                            resultingBal = await adjustWalletBalance(
                                cleanTargetUserId,
                                Math.abs(rawAmount),
                                txTypeName,
                                requestId,
                                `Approved ${reqType}`
                            );

                            let referrerId = userReferrers[cleanTargetUserId];
                            if (referrerId && reqType === 'deposit' && !firstDepositReferralClaimedUsers.has(cleanTargetUserId)) {
                                firstDepositReferralClaimedUsers.add(cleanTargetUserId);
                                let bonusForReferrer = 5;
                                let updatedRefBal = await adjustWalletBalance(
                                    referrerId,
                                    bonusForReferrer,
                                    'referral_bonus',
                                    requestId,
                                    `First deposit referral from ${cleanTargetUserId}`
                                );
                                referralEarnings[referrerId] = Number(((referralEarnings[referrerId] || 0) + bonusForReferrer).toFixed(2));

                                let refPayload = {
                                    type: 'bonus',
                                    amount: bonusForReferrer,
                                    adjustedAmount: bonusForReferrer,
                                    balance: updatedRefBal
                                };

                                let refSocket = findActiveSocketForUser(referrerId);
                                if (refSocket) {
                                    refSocket.emit('financialApproved', refPayload);
                                    refSocket.emit('chatNotification', { message: `🎁 ዎው! ጓደኛዎ የመጀመሪያውን ዲፖዚት በማድረጉ 5 ብር የሪፈራል ቦነስ አግኝተዋል!` });
                                } else {
                                    if (!offlineApprovedQueue[referrerId]) offlineApprovedQueue[referrerId] = [];
                                    offlineApprovedQueue[referrerId].push(refPayload);
                                }

                                for (let adminChatId of ADMIN_CHAT_IDS) {
                                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                        chat_id: adminChatId,
                                        text: `🎁 *ሪፈራል ቦነስ የተሰጠ:* ዩዘር ID \`${referrerId}\` ጓደኛው የመጀመሪያ ዲፖዚት በማድረጉ 5 ብር ተሸልሟል!`,
                                        parse_mode: 'Markdown'
                                    }).catch(() => {});
                                }
                            }
                        } else if (reqType === 'withdraw' || reqType === 'withdrawal') {
                            await recordWalletTransaction({
                                userId: cleanTargetUserId,
                                type: 'withdraw_approved',
                                delta: 0,
                                balanceBefore: resultingBal,
                                balanceAfter: resultingBal,
                                referenceId: requestId,
                                note: `Withdrawal of ${Math.abs(rawAmount)} approved`
                            });
                        }

                        let successPayload = {
                            type: reqData.type,
                            amount: rawAmount,
                            adjustedAmount: finalAmountForClient,
                            balance: resultingBal
                        };

                        if (targetSocket) {
                            targetSocket.emit('financialApproved', successPayload);
                        } else {
                            if (!offlineApprovedQueue[cleanTargetUserId]) {
                                offlineApprovedQueue[cleanTargetUserId] = [];
                            }
                            offlineApprovedQueue[cleanTargetUserId].push(successPayload);
                        }

                        if (reqData.chatId) {
                            let successMsg = `🎉 *AZ BINGO - የገንዘብ ጥያቄዎ ጸድቋል!*\n\nሰላም *${reqData.username}*፣ የጠየቁት ${rawAmount} ብር ተስተካክሏል። እናመሰግናለን! 🙏`;
                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                chat_id: reqData.chatId,
                                text: successMsg,
                                parse_mode: 'Markdown'
                            }).catch(() => {});
                        }

                        let approvedFinalText = `✅ *ጥያቄው ተረጋግጦ ጸድቋል!* \n👤 ስም: *${reqData.username}*\n🆔 ዩዘር ID: \`${cleanTargetUserId}\`\n💰 መጠን: *${reqData.amount} ብር*\n⏱ የላከበት ሰዓት: _${reqData.requestTimeStr || 'N/A'}_\n🆔 ሪኩዌስት ID: \`${requestId}\`\n✨ *(ሁኔታ: በአድሚን ጸድቆ ተጠናቋል)*`;

                        for (let adminId of ADMIN_CHAT_IDS) {
                            try {
                                await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageCaption`, {
                                    chat_id: adminId, message_id: messageId,
                                    caption: approvedFinalText, parse_mode: 'Markdown',
                                    reply_markup: { inline_keyboard: [] }
                                });
                            } catch (err) {
                                await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
                                    chat_id: adminId, message_id: messageId,
                                    text: approvedFinalText, parse_mode: 'Markdown',
                                    reply_markup: { inline_keyboard: [] }
                                }).catch(() => {});
                            }
                        }

                    } else {
                        await updateFinancialRequestStatusInDb(requestId, 'rejected', actorId || chatId);
                        let finalRejectedBalance = Number((userWallets[cleanTargetUserId] || 0).toFixed(2));
                        if (reqType === 'withdraw' || reqType === 'withdrawal') {
                            finalRejectedBalance = await adjustWalletBalance(
                                cleanTargetUserId,
                                Math.abs(rawAmount),
                                'withdraw_refund',
                                requestId,
                                'Rejected withdrawal refunded'
                            );
                        }

                        if (reqData.chatId) {
                            let rejectMsg = `❌ *AZ BINGO - የገንዘብ ጥያቄዎ ተሰርዟል!*\n\nሰላም *${reqData.username}*፣ የጠየቁት የክፍያ ጥያቄ (${reqData.amount} ብር) በአድሚኑ ተሰርዟል።\n\n⚠️ *ምክንያት:* ያስገቡት ደረሰኝ ወይም መረጃ ልክ አይደለም። እባክዎ ትክክለኛውን ደረሰኝ በማስገባት እንደገና ይሞክሩ። 🙏`;
                            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                                chat_id: reqData.chatId,
                                text: rejectMsg,
                                parse_mode: 'Markdown'
                            }).catch(() => {});
                        }

                        if (targetSocket) {
                            targetSocket.emit('financialRejected', { type: reqData.type, amount: rawAmount, balance: finalRejectedBalance, status: 'rejected' });
                            targetSocket.emit('updateBalance', { balance: finalRejectedBalance });
                        } else {
                            if (!offlineApprovedQueue[cleanTargetUserId]) offlineApprovedQueue[cleanTargetUserId] = [];
                            offlineApprovedQueue[cleanTargetUserId].push({
                                type: 'balance_update',
                                balance: finalRejectedBalance
                            });
                        }

                        let rejectedFinalText = `❌ *ጥያቄው ተሰርዟል!* \n👤 ስም: *${reqData.username}*\n🆔 ዩዘር ID: \`${cleanTargetUserId}\`\n💰 መጠን: *${reqData.amount} ብር*\n⏱ የላከበት ሰዓት: _${reqData.requestTimeStr || 'N/A'}_\n🆔 ሪኩዌስት ID: \`${requestId}\`\n⚠️ *(ሁኔታ: በአድሚን ተሰርዟል - ብሩ ተመልሷል)*`;

                        for (let adminId of ADMIN_CHAT_IDS) {
                            try {
                                await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageCaption`, {
                                    chat_id: adminId, message_id: messageId,
                                    caption: rejectedFinalText, parse_mode: 'Markdown',
                                    reply_markup: { inline_keyboard: [] }
                                });
                            } catch (err) {
                                await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
                                    chat_id: adminId, message_id: messageId,
                                    text: rejectedFinalText, parse_mode: 'Markdown',
                                    reply_markup: { inline_keyboard: [] }
                                }).catch(() => {});
                            }
                        }
                    }

                    try {
                        await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, { callback_query_id: callbackQuery.id });
                    } catch (e) {}
                }
            }
        }
    } catch (err) {
        nextDelayMs = 3000;
    }
    setTimeout(pollTelegramUpdates, nextDelayMs);
}
setTimeout(pollTelegramUpdates, 2000);

async function sendAdminFinancialRequest(requestId, type, amount, username, userId, currentBalance, phone, receipt) {
    if (!TELEGRAM_BOT_TOKEN || !ADMIN_CHAT_IDS.length) return;
    let isWithdraw = (type === 'withdraw' || type === 'withdrawal');
    let reqTypeTitle = isWithdraw ? '🏧 ቴሌብር ዊዝድሮዋል' : '💳 ቴሌብር ዲፖዚት';
    let requestTimeStr = new Date().toLocaleString('en-US', { timeZone: 'Africa/Addis_Ababa' });

    let message = `🔔 *AZ BINGO - ${reqTypeTitle}*\n\n👤 ስም: *${username || 'ተጫዋች'}*\n🆔 ዩዘር ID: \`${userId}\`\n💰 ቀሪ ሂሳብ: *${currentBalance} ብር*\n📥 የጠየቀው: *${amount} ብር*\n📱 ስልክ: ${phone || 'አልተሰጠም'}\n⏱ የላከበት ሰዓት: _${requestTimeStr}_\n🆔 ሪኩዌስት ID: \`${requestId}\``;
    if (receipt) message += `\n\n📄 *ደረሰኝ / SMS:*\n\`${receipt}\``;

    for (let adminChatId of ADMIN_CHAT_IDS) {
        try {
            await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                chat_id: adminChatId, text: message, parse_mode: 'Markdown',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: "✅ አጽድቅ", callback_data: "app_" + requestId },
                            { text: "❌ ሰርዝ", callback_data: "rej_" + requestId }
                        ]
                    ]
                }
            });
        } catch (error) {}
    }
}

app.post('/api/financial-request', async (req, bodyRes) => {
    try {
        let { type, amount, username, userId, receiptText, receiptImage } = req.body;
        const normalizedType = String(type || 'deposit').toLowerCase().trim();
        const isWithdraw = (normalizedType === 'withdraw' || normalizedType === 'withdrawal');

        if (!isWithdraw && isDepositLocked) {
            return bodyRes.json({ success: false, message: "⚠️ ለጊዜው በሲስተም ጥገና ምክንያት አገልግሎት አይሰጥም!" });
        }
        if (isWithdraw && isWithdrawLocked) {
            return bodyRes.json({ success: false, message: "⚠️ ለጊዜው በሲስተም ጥገና ምክንያት አገልግሎት አይሰጥም!" });
        }

        const parsedAmount = normalizePositiveAmount(amount);
        if (parsedAmount === null) {
            return bodyRes.json({ success: false, message: "⚠️ እባክዎ ትክክለኛ የብር መጠን ያስገቡ!" });
        }

        let cleanUserId = String(userId || '').trim();
        if (!/^\d+$/.test(cleanUserId)) {
            return bodyRes.json({ success: false, message: "⚠️ ትክክለኛ የተጠቃሚ ID አልተገኘም!" });
        }

        await addUserToDbAndSet(cleanUserId);

        let lastRequestTime = userLastRequestTimeMap[cleanUserId] || 0;
        let nowTime = Date.now();
        let cooldownTime = 10 * 60 * 1000;

        if (nowTime - lastRequestTime < cooldownTime) {
            let remainingSecs = Math.ceil((cooldownTime - (nowTime - lastRequestTime)) / 1000);
            let remainingMins = Math.ceil(remainingSecs / 60);
            return bodyRes.json({ success: false, message: `⚠️ እባክዎ ተጨማሪ የክፍያ ጥያቄ ከማስተላለፍዎ በፊት ${remainingMins} ደቂቃ ይጠብቁ!` });
        }

        let updatedWalletBal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });

        if (isWithdraw) {
            const debitResult = await debitWalletBalanceIfSufficient(
                cleanUserId,
                parsedAmount,
                'withdraw_hold',
                null,
                `Withdrawal hold ${parsedAmount}`
            );
            if (!debitResult.ok) {
                return bodyRes.json({ success: false, message: "⚠️ በቂ ቀሪ ሂሳብ የለዎትም!" });
            }
            updatedWalletBal = debitResult.balance;
        }

        userLastRequestTimeMap[cleanUserId] = nowTime;

        let requestId = 'req_' + Math.floor(Math.random() * 1000000) + '_' + Date.now();
        let requestTimeStr = new Date().toLocaleString('en-US', { timeZone: 'Africa/Addis_Ababa' });

        const reqRecord = {
            userId: cleanUserId,
            chatId: cleanUserId,
            type: normalizedType,
            amount: parsedAmount,
            username: username || 'ተጫዋች',
            phone: null,
            receiptText: receiptText || null,
            hasReceiptImage: Boolean(receiptImage && receiptImage.startsWith('data:image')),
            socketId: null,
            timestamp: Date.now(),
            requestTimeStr: requestTimeStr,
            status: 'pending'
        };

        pendingRequests[requestId] = reqRecord;
        await saveFinancialRequestToDb({ requestId, ...reqRecord });

        const reqTypeTitle = isWithdraw ? '🏧 ቴሌብር ዊዝድሮዋል' : '💳 ቴሌብር ዲፖዚት';
        let caption = `🔔 *AZ BINGO - ${reqTypeTitle}*\n\n👤 ስም: *${username || 'ተጫዋች'}*\n🆔 ዩዘር ID: \`${cleanUserId}\`\n💰 ቀሪ ሂሳብ: *${updatedWalletBal} ብር*\n📥 የጠየቀው: *${parsedAmount} ብር*\n⏱ የላከበት ሰዓት: _${requestTimeStr}_\n🆔 ሪኩዌስት ID: \`${requestId}\``;

        if (receiptText) {
            caption += `\n\n📄 *የደረሰኝ ጽሑፍ (SMS):*\n\`${receiptText}\``;
        }

        for (let adminChatId of ADMIN_CHAT_IDS) {
            try {
                if (receiptImage && receiptImage.startsWith('data:image')) {
                    let base64Data = receiptImage.replace(/^data:image\/\w+;base64,/, "");
                    let buffer = Buffer.from(base64Data, 'base64');

                    let formDataTelegram = new (require('form-data'))();
                    formDataTelegram.append('chat_id', adminChatId);
                    formDataTelegram.append('photo', buffer, { filename: 'receipt.jpg' });
                    formDataTelegram.append('caption', caption);
                    formDataTelegram.append('parse_mode', 'Markdown');
                    formDataTelegram.append('reply_markup', JSON.stringify({
                        inline_keyboard: [
                            [
                                { text: "✅ አጽድቅ", callback_data: "app_" + requestId },
                                { text: "❌ ሰርዝ", callback_data: "rej_" + requestId }
                            ]
                        ]
                    }));

                    axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`, formDataTelegram, {
                        headers: formDataTelegram.getHeaders()
                    }).catch(() => {});
                } else {
                    axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                        chat_id: adminChatId,
                        text: caption,
                        parse_mode: 'Markdown',
                        reply_markup: {
                            inline_keyboard: [
                                [
                                    { text: "✅ አጽድቅ", callback_data: "app_" + requestId },
                                    { text: "❌ ሰርዝ", callback_data: "rej_" + requestId }
                                ]
                            ]
                        }
                    }).catch(() => {});
                }
            } catch (e) {}
        }

        bodyRes.json({
            success: true,
            message: "✅ ጥያቄዎ ለአድሚን ተልኳል!",
            newBalance: updatedWalletBal,
            request: {
                id: requestId,
                type: normalizedType,
                amount: parsedAmount,
                status: 'pending',
                time: requestTimeStr
            }
        });
    } catch (err) {
        bodyRes.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/game/wallet', async (req, res) => {
    try {
        const cleanUserId = String(req.query.userId || '').trim();
        if (!/^\d+$/.test(cleanUserId)) {
            return res.status(400).json({ ok: false, message: "Invalid userId" });
        }
        const bal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });
        return res.json({ ok: true, userId: cleanUserId, balance: bal });
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

app.post('/api/game/wallet/action', async (req, res) => {
    try {
        const body = req.body || {};
        const result = await processSharedGameWalletAction(body);
        if (!result.ok) {
            return res.json(result);
        }

        const targetSocket = findActiveSocketForUser(result.userId);
        if (targetSocket) {
            targetSocket.emit('updateBalance', { balance: result.balance });
        }
        io.emit('ludoBalanceUpdated', { userId: result.userId, balance: result.balance });

        return res.json(result);
    } catch (err) {
        return res.status(500).json({ ok: false, message: err.message });
    }
});

app.get('/api/ludo/balance', async (req, res) => {
    try {
        const cleanUserId = String(req.query.userId || '').trim();
        if (!/^\d+$/.test(cleanUserId)) {
            return res.status(400).json({ success: false, message: "Invalid userId" });
        }
        const bal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });
        return res.json({ success: true, userId: cleanUserId, balance: bal });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/ludo/balance/sync', async (req, res) => {
    try {
        const cleanUserId = String(req.body.userId || '').trim();
        if (!/^\d+$/.test(cleanUserId)) {
            return res.status(400).json({ success: false, message: "Invalid userId" });
        }

        if (req.body.delta !== undefined && Number.isFinite(Number(req.body.delta))) {
            const deltaNum = Number(req.body.delta);
            const actionType = deltaNum >= 0 ? 'credit' : 'debit';
            const resAction = await processSharedGameWalletAction({
                userId: cleanUserId,
                game: 'ludo',
                actionType,
                amount: Math.abs(deltaNum)
            });
            const updatedBal = resAction.ok ? resAction.balance : await ensureUserWalletInMemory(cleanUserId);
            io.emit('ludoBalanceUpdated', { userId: cleanUserId, balance: updatedBal });
            return res.json({ success: true, userId: cleanUserId, balance: updatedBal });
        }

        if (req.body.balance !== undefined && Number.isFinite(Number(req.body.balance)) && Number(req.body.balance) >= 0) {
            const updatedBal = await runWithUserWalletLock(cleanUserId, async () => {
                return setWalletBalance(cleanUserId, Number(req.body.balance), 'ludo_sync', null, 'Ludo set balance');
            });
            io.emit('ludoBalanceUpdated', { userId: cleanUserId, balance: updatedBal });
            return res.json({ success: true, userId: cleanUserId, balance: updatedBal });
        }

        const currentBal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });
        return res.json({ success: true, userId: cleanUserId, balance: currentBal });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

io.on('connection', (socket) => {
    connectedRealPlayers.push(socket.id);
    if (!globalRoom.gameActive) {
        updateRoomPlayersAndPot(true);
    }

    socket.emit('syncGameState', buildSyncStateForSocket(socket));
    refreshTakenCardsList(false);

    socket.emit('financialLockStatus', { isDepositLocked, isWithdrawLocked });
    socket.emit('telebirrConfigUpdated', telebirrConfig);
    socket.emit('botConfigUpdated', botConfig);
    socket.emit('adminSettingsSync', getAdminSettingsSnapshot());

    socket.on('ludoSyncState', (synced) => {
        if (!synced || typeof synced !== 'object') return;
        const senderUserId = (socket.data && socket.data.userId) || synced.userId;
        if (senderUserId) {
            socket.data.userId = String(senderUserId).trim();
        }

        const incomingVersion = Number(synced.version) || 0;
        const currentVersion = Number(ludoLiveState.version) || 0;
        const isSameMatch = synced.matchId && synced.matchId === ludoLiveState.matchId;

        if (isSameMatch && incomingVersion > 0 && incomingVersion < currentVersion) {
            return;
        }

        const nextPendingQueue = Array.isArray(synced.pendingQueue)
            ? synced.pendingQueue.slice(0, 3)
            : (ludoLiveState.pendingQueue || []);

        const nextPlayers = Array.isArray(synced.players)
            ? sanitizeLudoPlayersForSync(synced.players, nextPendingQueue)
            : sanitizeLudoPlayersForSync(ludoLiveState.players || [], nextPendingQueue);

        const realPlayersCount = nextPlayers.filter(p => p && p.isReal).length;
        const safeTurnIndex = nextPlayers.length > 0 && typeof synced.turnIndex === 'number'
            ? (synced.turnIndex % nextPlayers.length)
            : 0;

        const nextPreStartSeconds = typeof synced.preStartSeconds === 'number'
            ? Math.max(0, Math.floor(synced.preStartSeconds))
            : (ludoLiveState.preStartSeconds || 0);

        const nextPreStartOpenSeatAvailable = synced.preStartOpenSeatAvailable !== undefined
            ? Boolean(synced.preStartOpenSeatAvailable)
            : Boolean(ludoLiveState.preStartOpenSeatAvailable);

        const nextPreStartPromotedCount = typeof synced.preStartPromotedCount === 'number'
            ? Math.max(0, Math.floor(synced.preStartPromotedCount))
            : (ludoLiveState.preStartPromotedCount || 0);

        const isNewMatchRound = Boolean(
            synced.matchId &&
            synced.matchId !== ludoLiveState.matchId &&
            synced.status !== 'pending_lobby'
        );
        const nextRoundProfile = isNewMatchRound ? getNextLudoRoundProfile() : null;

        let nextDeadline = Number(synced.turnDeadlineAt) || ludoLiveState.turnDeadlineAt || (Date.now() + LUDO_TURN_WINDOW_MS);
        if (safeTurnIndex !== ludoLiveState.turnIndex || isNewMatchRound) {
            nextDeadline = Number(synced.turnDeadlineAt) || (Date.now() + LUDO_TURN_WINDOW_MS);
        }

        ludoLiveState = {
            version: Math.max(currentVersion + 1, incomingVersion || 1),
            roundId: nextRoundProfile ? nextRoundProfile.roundId : (synced.roundId || ludoLiveState.roundId),
            dicePercents: nextRoundProfile
                ? nextRoundProfile.dicePercents
                : (Array.isArray(synced.dicePercents) && synced.dicePercents.length === 6
                    ? synced.dicePercents
                    : ludoLiveState.dicePercents),
            matchId: nextPlayers.length > 0 ? (synced.matchId || ludoLiveState.matchId) : null,
            status: nextPlayers.length > 0 ? (synced.status || 'playing') : 'waiting_selection',
            players: nextPlayers,
            realPlayersCount,
            turnIndex: safeTurnIndex,
            turnDeadlineAt: nextPlayers.length > 0 ? nextDeadline : null,
            lastDice: synced.lastDice !== undefined ? synced.lastDice : (ludoLiveState.lastDice || 6),
            awaitingMove: Boolean(synced.awaitingMove),
            winner: synced.winner || null,
            pendingQueue: nextPendingQueue,
            preStartSeconds: nextPreStartSeconds,
            preStartOpenSeatAvailable: nextPreStartOpenSeatAvailable,
            preStartPromotedCount: nextPreStartPromotedCount,
            lastCaptureAt: Number(synced.lastCaptureAt) || ludoLiveState.lastCaptureAt || 0,
            updatedAt: Date.now()
        };

        if (ludoLiveState.status === 'finished' && !ludoNextRoundTimer) {
            scheduleNextServerLudoMatch();
        }

        broadcastLudoStateToAll(true);
    });

    socket.on('ludoReclaimManualTurn', (payload = {}) => {
        const uid = String(payload.userId || (socket.data && socket.data.userId) || '').trim();
        if (!uid || !Array.isArray(ludoLiveState.players)) return;

        let changed = false;
        ludoLiveState.players.forEach((p, idx) => {
            if (p && p.isReal && String(p.userId).trim() === uid) {
                p.autoPilot = false;
                p.timeoutCycles = 0;
                p.turnDeadlineAt = Date.now() + LUDO_TURN_WINDOW_MS;
                if (idx === (ludoLiveState.turnIndex % ludoLiveState.players.length)) {
                    ludoLiveState.turnDeadlineAt = p.turnDeadlineAt;
                }
                changed = true;
            }
        });

        if (changed) {
            ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
            broadcastLudoStateToAll(true);
        }
    });

    socket.on('ludoSetContinueNextRound', (payload = {}) => {
        const uid = String(payload.userId || (socket.data && socket.data.userId) || '').trim();
        if (!uid) return;
        const shouldContinue = Boolean(payload.continueNextRound);

        if (Array.isArray(ludoLiveState.players)) {
            ludoLiveState.players.forEach(p => {
                if (p && p.isReal && String(p.userId).trim() === uid) {
                    p.wantContinueNextRound = shouldContinue;
                }
            });
        }

        if (!shouldContinue && ludoLiveState.status === 'finished') {
            const nextProfile = getNextLudoRoundProfile();
            const queuedReal = Array.isArray(ludoLiveState.pendingQueue) ? ludoLiveState.pendingQueue : [];
            const nextPlayers = buildRotatedPlayersFromQueueAndCurrent(ludoLiveState.players, queuedReal);

            if (ludoNextRoundTimer) {
                clearTimeout(ludoNextRoundTimer);
                ludoNextRoundTimer = null;
            }

            if (nextPlayers.length > 0) {
                ludoLiveState = {
                    ...ludoLiveState,
                    version: (Number(ludoLiveState.version) || 1) + 1,
                    roundId: nextProfile.roundId,
                    dicePercents: nextProfile.dicePercents,
                    matchId: 'M-' + Date.now(),
                    status: 'playing',
                    players: nextPlayers,
                    realPlayersCount: nextPlayers.filter(p => p && p.isReal).length,
                    turnIndex: 0,
                    turnDeadlineAt: Date.now() + LUDO_TURN_WINDOW_MS,
                    lastDice: 6,
                    awaitingMove: false,
                    winner: null,
                    pendingQueue: [],
                    updatedAt: Date.now()
                };
            } else {
                ludoLiveState = {
                    ...ludoLiveState,
                    version: (Number(ludoLiveState.version) || 1) + 1,
                    roundId: nextProfile.roundId,
                    dicePercents: nextProfile.dicePercents,
                    matchId: null,
                    status: 'waiting_selection',
                    players: [],
                    realPlayersCount: 0,
                    turnIndex: 0,
                    turnDeadlineAt: null,
                    winner: null,
                    pendingQueue: [],
                    updatedAt: Date.now()
                };
            }
        } else {
            ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
        }

        broadcastLudoStateToAll(true);
    });

    socket.on('registerRealUser', async (userData) => {
        if (userData && userData.userId) {
            let userId = String(userData.userId).trim();
            if (!userId) return;

            socket.data.userId = userId;

            let ludoChangedOnReconnect = false;
            if (ludoLiveState && Array.isArray(ludoLiveState.players)) {
                ludoLiveState.players.forEach(pl => {
                    if (pl && pl.isReal && String(pl.userId).trim() === userId) {
                        pl.autoPilot = false;
                        pl.timeoutCycles = 0;
                        pl.turnDeadlineAt = Date.now() + LUDO_TURN_WINDOW_MS;
                        ludoChangedOnReconnect = true;
                    }
                });
                if (ludoChangedOnReconnect) {
                    ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
                }
            }

            await addUserToDbAndSet(userId);
            await loadClaimedWelcomeBonusUsersFromDb();

            if (!globalRoom.gameActive) {
                Object.keys(globalRoom.playerRoundCards).forEach(sId => {
                    if (globalRoom.playerRoundCards[sId].userId === userId) {
                        delete globalRoom.playerRoundCards[sId];
                    }
                });
            } else {
                rebindUserRoundCardsToSocket(userId, socket.id, userData.username || userData.fullName || 'ተጫዋች');
            }

            delete globalRoom.playerTemporaryCards[socket.id];

            onlineRealUsers = onlineRealUsers.filter(u => u.userId !== userId);
            onlineRealUsers.push({ socketId: socket.id, userId: userId, username: userData.username || 'No Username', fullName: userData.fullName || 'ተጫዋች' });

            let currentWalletAfterInit = await runWithUserWalletLock(userId, async () => {
                await ensureUserWalletInMemory(userId);

                if (!claimedWelcomeBonusUsers.has(userId) && (userWallets[userId] || 0) === 0) {
                    await markWelcomeBonusClaimed(userId);
                    const prevBal = Number((userWallets[userId] || 0).toFixed(2));
                    const nextBal = Number((prevBal + 20).toFixed(2));
                    userWallets[userId] = nextBal;
                    await saveWalletToDb(userId, nextBal);
                    await recordWalletTransaction({
                        userId,
                        type: 'welcome_bonus',
                        delta: 20,
                        balanceBefore: prevBal,
                        balanceAfter: nextBal,
                        referenceId: null,
                        note: 'First-time welcome bonus'
                    });
                    socket.emit('welcomeBonusGranted', {
                        amount: 20,
                        balance: nextBal,
                        message: "እንኳን ደህና መጡ! የመጀመሪያ የአንድ ጊዜ የ20 ብር ቦነስ ተሰጥቷል!"
                    });
                } else {
                    await markWelcomeBonusClaimed(userId);
                }

                return Number((userWallets[userId] || 0).toFixed(2));
            });

            if (offlineApprovedQueue[userId] && offlineApprovedQueue[userId].length > 0) {
                offlineApprovedQueue[userId].forEach(item => {
                    socket.emit('financialApproved', item);
                });
                delete offlineApprovedQueue[userId];
            }

            let botUsername = "AzBIng2obot";
            let myReferralLink = `https://t.me/${botUsername}?start=${userId}`;
            let myTotalEarnings = referralEarnings[userId] || 0;

            socket.emit('updateBalance', { balance: currentWalletAfterInit });
            socket.emit('referralData', { referralLink: myReferralLink, totalEarnings: myTotalEarnings });
            socket.emit('adminSettingsSync', getAdminSettingsSnapshot());

            refreshTakenCardsList(false);
            if (!globalRoom.gameActive) {
                updateRoomPlayersAndPot(true);
            }
            socket.emit('syncGameState', buildSyncStateForSocket(socket));

            if (ludoLiveState && Array.isArray(ludoLiveState.players) && ludoLiveState.players.length > 0) {
                socket.emit('ludoSyncState', {
                    ...ludoLiveState,
                    reconnectedUserId: userId,
                    reconnectedAt: Date.now()
                });
                if (ludoChangedOnReconnect) {
                    broadcastLudoStateToAll(true);
                }
            }
        }
    });

    socket.on('ludoSyncBalance', async (data) => {
        const rawCandidate = (data && data.userId) || (socket.data && socket.data.userId);
        const cleanUserId = String(rawCandidate || '').trim();
        if (!/^\d+$/.test(cleanUserId)) return;

        let nextBal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });

        if (data.delta !== undefined && Number.isFinite(Number(data.delta))) {
            const deltaNum = Number(data.delta);
            const actionType = deltaNum >= 0 ? 'credit' : 'debit';
            const resAction = await processSharedGameWalletAction({
                userId: cleanUserId,
                game: 'ludo',
                actionType,
                amount: Math.abs(deltaNum)
            });
            if (resAction.ok) nextBal = resAction.balance;
        } else if (data.balance !== undefined && Number.isFinite(Number(data.balance)) && Number(data.balance) >= 0) {
            nextBal = await runWithUserWalletLock(cleanUserId, async () => {
                return setWalletBalance(cleanUserId, Number(data.balance), 'ludo_sync', null, 'Ludo socket set balance');
            });
        }

        socket.emit('updateBalance', { balance: nextBal });
        io.emit('ludoBalanceUpdated', { userId: cleanUserId, balance: nextBal });
    });

    socket.on('playerClaimBingo', (data) => {
        if (!globalRoom.gameActive || isFinishingRound) return;

        if (!enableOnlyRealUsersMode && !globalRoom.allowRealWinnerThisRound) {
            socket.emit('cardSelectionError', "⚠️ በዚህ ዙር የእርስዎ ካርድ አሸናፊ አልሆነም!");
            return;
        }

        let userId = String(data.userId || socket.data.userId || '').trim();
        let cardNum = Number(data.cardNum);
        let playerRoundEntry = globalRoom.playerRoundCards[socket.id];
        let ownsCardInRound = Boolean(
            playerRoundEntry &&
            Array.isArray(playerRoundEntry.cards) &&
            playerRoundEntry.cards.map(Number).includes(cardNum)
        );

        if (!ownsCardInRound && userId) {
            const reboundCards = rebindUserRoundCardsToSocket(userId, socket.id, data.username);
            ownsCardInRound = reboundCards.map(Number).includes(cardNum);
        }

        if (!ownsCardInRound) {
            socket.emit('cardSelectionError', "⚠️ ይህ ካርድ በአሁኑ ዙር በእርስዎ ስም አልተመዘገበም!");
            return;
        }

        let cList = getCartelaNumbers(cardNum);
        let matched = getWinningMatchedIndices(cList, globalRoom.calledNumbers);

        if (matched) {
            announceWinnersAndFinish([{
                username: data.username || 'ተጫዋች',
                socketId: socket.id,
                userId: userId,
                isBot: false,
                cardNum: cardNum,
                matched: matched
            }]);
        } else {
            socket.emit('cardSelectionError', "⚠️ ማሳሰቢያ፡ የእርስዎ ካርድ ገና ሙሉ ማሸነፊያ (Pattern) አላሟላም!");
        }
    });

    socket.on('getAdminRealUsers', () => {
        socket.emit('adminRealUsersListUpdate', onlineRealUsers);
        socket.emit('adminSettingsSync', getAdminSettingsSnapshot());
        socket.emit('financialLockStatus', { isDepositLocked, isWithdrawLocked });
        socket.emit('telebirrConfigUpdated', telebirrConfig);
        socket.emit('botConfigUpdated', botConfig);
        socket.emit('syncGameState', buildSyncStateForSocket(socket));
    });

    socket.on('adminCheckUserBalance', async (data) => {
        if (data && data.targetUserId) {
            let tId = String(data.targetUserId).trim();
            let foundBalance = await runWithUserWalletLock(tId, async () => {
                return ensureUserWalletInMemory(tId);
            });

            socket.emit('adminUserBalanceResponse', {
                success: true,
                targetUserId: tId,
                balance: foundBalance,
                message: `👤 ዩዘር ID (${tId}) ቀሪ ሂሳብ: ${foundBalance} ብር`
            });
        }
    });

    socket.on('adminToggleLock', (data) => {
        if (!data) return;
        if (data.type === 'deposit') {
            isDepositLocked = Boolean(data.locked);
        } else if (data.type === 'withdraw') {
            isWithdrawLocked = Boolean(data.locked);
        }
        io.emit('financialLockStatus', { isDepositLocked, isWithdrawLocked });
        io.emit('adminSettingsSync', getAdminSettingsSnapshot());
        socket.emit('adminLockResponse', { success: true, message: `✅ የተሳካ ሁኔታ ተቀይሯል!` });
    });

    socket.on('adminUpdateTelebirr', (data) => {
        if (data && data.phone) {
            telebirrConfig.phone = String(data.phone).trim();
            if (data.name) telebirrConfig.name = String(data.name).trim();

            saveTelebirrConfigToDisk();
            io.emit('telebirrConfigUpdated', telebirrConfig);
            io.emit('adminSettingsSync', getAdminSettingsSnapshot());
            socket.emit('adminTelebirrResponse', { success: true, message: `✅ የቴሌብር ቁጥር ተቀይሯል!` });
        }
    });

    socket.on('adminUpdateBotConfig', (data) => {
        if (data && data.minBots !== undefined && data.maxBots !== undefined) {
            let minB = parseInt(data.minBots);
            let maxB = parseInt(data.maxBots);

            if (!isNaN(minB) && !isNaN(maxB)) {
                if (minB < 1) minB = 1;
                if (maxB < minB) maxB = minB;

                botConfig.minBots = minB;
                botConfig.maxBots = maxB;

                saveBotConfigToDisk();
                io.emit('botConfigUpdated', botConfig);
                io.emit('adminSettingsSync', getAdminSettingsSnapshot());
                if (!globalRoom.gameActive) {
                    updateRoomPlayersAndPot(true);
                }

                socket.emit('adminBotResponse', { success: true, message: `✅ የቦቶች ብዛት (Min: ${minB}, Max: ${maxB}) ተስተካክሏል!` });
            } else {
                socket.emit('adminBotResponse', { success: false, message: `⚠️ እባክዎ ትክክለኛ ቁጥሮችን ያስገቡ!` });
            }
        }
    });

    socket.on('adminSendBonus', async (data) => {
        if (!data || !data.targetUserId) return;
        let targetUserId = String(data.targetUserId).trim();
        let bonusAmount = normalizePositiveAmount(data.amount) || 20;

        let updatedBal = await adjustWalletBalance(
            targetUserId,
            bonusAmount,
            'admin_bonus',
            null,
            'Admin panel bonus'
        );

        let bonusPayload = {
            type: 'bonus',
            amount: bonusAmount,
            adjustedAmount: bonusAmount,
            balance: updatedBal
        };

        let targetSocket = findActiveSocketForUser(targetUserId);
        if (targetSocket) {
            targetSocket.emit('financialApproved', bonusPayload);
            socket.emit('adminBonusResponse', { success: true, message: `✅ ለዩዘር ID (${targetUserId}) ${bonusAmount} ብር ቦነስ ተልኮ አካውንቱ ላይ ገቢ ሆኗል!` });
        } else {
            if (!offlineApprovedQueue[targetUserId]) {
                offlineApprovedQueue[targetUserId] = [];
            }
            offlineApprovedQueue[targetUserId].push(bonusPayload);
            socket.emit('adminBonusResponse', { success: true, message: `📌 ዩዘሩ ኦንላይን አይደለም። አፕ ሲከፍት የ ${bonusAmount} ብር ቦነሱ በራስ-ሰር አካውንቱ ላይ ይገባል!` });
        }
    });

    socket.on('adminBroadcastMessage', async (data) => {
        let messageText = data && data.message ? String(data.message).trim() : null;

        if (!messageText) {
            socket.emit('adminBroadcastResponse', { success: false, message: "⚠️ እባክዎ የሚላከውን መልእክት ይጻፉ!" });
            return;
        }

        if (MONGODB_URI && mongoose.connection.readyState === 1) {
            try {
                const dbUsers = await RegisteredUser.find({}, { userId: 1, _id: 0 }).lean();
                dbUsers.forEach(u => {
                    if (u.userId) allRegisteredUsers.add(String(u.userId));
                });
            } catch (e) {}
        }

        const allKnownIds = new Set([
            ...allRegisteredUsers,
            ...Object.keys(userWallets || {}),
            ...claimedWelcomeBonusUsers,
            ...Object.keys(userReferrers || {}),
            ...Object.values(userReferrers || {})
        ]);

        const allUserIds = [...allKnownIds].filter(id => /^\d+$/.test(String(id).trim()));

        (async () => {
            for (let uId of allUserIds) {
                try {
                    await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
                        chat_id: uId,
                        text: `📢 AZ BINGO - ማስታወቂያ\n\n${messageText}`
                    });
                    await new Promise(resolve => setTimeout(resolve, 150));
                } catch (e) {}
            }
        })();

        socket.emit('adminBroadcastResponse', {
            success: true,
            message: `✅ ማስታወቂያው ለተጠቃሚዎች በሂደት ላይ ይላካል! (አጠቃላይ ተመዝጋቢዎች: ${allUserIds.length})`
        });
    });

    socket.on('tempSelectCards', (cards) => {
        if (Array.isArray(cards)) {
            globalRoom.playerTemporaryCards[socket.id] = cards;
            refreshTakenCardsList(false);
        }
    });

    socket.on('confirmCards', async (data) => {
        if (data && data.cards && Array.isArray(data.cards)) {
            let userId = String(data.userId || '').trim();
            if (!userId) {
                socket.emit('cardSelectionError', "⚠️ የተጠቃሚ መታወቂያ አልተገኘም!");
                return;
            }

            await addUserToDbAndSet(userId);
            let cleanCards = Array.from(new Set(data.cards.map(Number).filter(n => n >= 1 && n <= 500)));

            if (cleanCards.length === 0 || cleanCards.length > 2) {
                socket.emit('cardSelectionError', "⚠️ ከ 1 እስከ 2 ካርድ ብቻ መምረጥ ይችላሉ!");
                return;
            }

            if (globalRoom.gameActive) {
                socket.emit('cardSelectionError', "⚠️ ጨዋታው ተጀምሯል! በቀጣዩ ዙር ይሞክሩ።");
                return;
            }

            let prevCards = (globalRoom.playerRoundCards[socket.id] && Array.isArray(globalRoom.playerRoundCards[socket.id].cards))
                ? globalRoom.playerRoundCards[socket.id].cards
                : [];
            let prevCost = prevCards.length * 10;
            let newCost = cleanCards.length * 10;
            let diffCost = newCost - prevCost;

            const cardTxResult = await runWithUserWalletLock(userId, async () => {
                const currentBal = await ensureUserWalletInMemory(userId);
                if (diffCost > 0 && currentBal < diffCost) {
                    return { ok: false, balance: currentBal };
                }
                const nextBal = Number(Math.max(0, currentBal - diffCost).toFixed(2));
                const actualDelta = Number((nextBal - currentBal).toFixed(2));
                userWallets[userId] = nextBal;
                await saveWalletToDb(userId, nextBal);
                if (actualDelta !== 0) {
                    await recordWalletTransaction({
                        userId,
                        type: actualDelta < 0 ? 'card_purchase' : 'card_refund',
                        delta: actualDelta,
                        balanceBefore: currentBal,
                        balanceAfter: nextBal,
                        referenceId: globalRoom.roundId,
                        note: `Cards: [${cleanCards.join(', ')}]`
                    });
                }
                return { ok: true, balance: nextBal };
            });

            if (!cardTxResult.ok) {
                socket.emit('cardSelectionError', "⚠️ በቂ ሂሳብ የለዎትም!");
                socket.emit('updateBalance', { balance: cardTxResult.balance });
                return;
            }

            globalRoom.playerRoundCards[socket.id] = {
                cards: cleanCards,
                username: data.username || 'ተጫዋች',
                userId: userId
            };
            if (globalRoom.playerTemporaryCards[socket.id]) {
                delete globalRoom.playerTemporaryCards[socket.id];
            }

            refreshTakenCardsList(false);
            if (!globalRoom.gameActive) {
                updateRoomPlayersAndPot(true);
            }

            socket.emit('cardSelectionSuccess', { roundId: globalRoom.roundId, balance: cardTxResult.balance });
            socket.emit('updateBalance', { balance: cardTxResult.balance });
        }
    });

    socket.on('adminSetNextWinner', (data) => {
        if (!data) return;
        let winnerType = data.winnerType ? String(data.winnerType).trim() : null;

        if (winnerType === 'only_real_users_mode') {
            enableOnlyRealUsersMode = true;
            forcedNextWinner = 'random_real';
            if (!globalRoom.gameActive) updateRoomPlayersAndPot(true);
            io.emit('adminSettingsSync', getAdminSettingsSnapshot());
            socket.emit('adminWinnerResponse', { success: true, message: `✅ ሁነታው ወደ [ሪል ዩዘሮች ብቻ - True Random] ተቀይሯል!` });
        } else if (winnerType === 'standard_bot_mode') {
            enableOnlyRealUsersMode = false;
            forcedNextWinner = null;
            if (!globalRoom.gameActive) updateRoomPlayersAndPot(true);
            io.emit('adminSettingsSync', getAdminSettingsSnapshot());
            socket.emit('adminWinnerResponse', { success: true, message: `✅ ሁነታው ወደ [መደበኛ (ቦቶች + ሪል)] ተመለሰ!` });
        } else {
            forcedNextWinner = winnerType;
            io.emit('adminSettingsSync', getAdminSettingsSnapshot());
            socket.emit('adminWinnerResponse', { success: true, message: `✅ ቀጣዩ አሸናፊ ተስተካክሏል` });
        }
    });

    socket.on('financialRequest', async (data) => {
        if (!data) return;
        const normalizedType = String(data.type || 'deposit').toLowerCase().trim();
        const isWithdraw = (normalizedType === 'withdraw' || normalizedType === 'withdrawal');
        let { amount, username, userId, phone, receipt, telegramChatId } = data;

        if (isWithdraw && isWithdrawLocked) {
            socket.emit('financialError', { message: "⚠️ ለጊዜው በሲስተም ጥገና ምክንያት አገልግሎት አይሰጥም!" });
            return;
        }
        if (!isWithdraw && isDepositLocked) {
            socket.emit('financialError', { message: "⚠️ ለጊዜው በሲስተም ጥገና ምክንያት አገልግሎት አይሰጥም!" });
            return;
        }

        const parsedAmount = normalizePositiveAmount(amount);
        if (parsedAmount === null) {
            socket.emit('financialError', { message: "⚠️ እባክዎ ትክክለኛ የብር መጠን ያስገቡ!" });
            return;
        }

        let cleanUserId = String(userId || '').trim();
        if (!cleanUserId) {
            socket.emit('financialError', { message: "⚠️ የተጠቃሚ መታወቂያ አልተገኘም!" });
            return;
        }

        await addUserToDbAndSet(cleanUserId);

        let lastRequestTime = userLastRequestTimeMap[cleanUserId] || 0;
        let nowTime = Date.now();
        let cooldownTime = 10 * 60 * 1000;

        if (nowTime - lastRequestTime < cooldownTime) {
            let remainingSecs = Math.ceil((cooldownTime - (nowTime - lastRequestTime)) / 1000);
            let remainingMins = Math.ceil(remainingSecs / 60);
            socket.emit('financialError', { message: `⚠️ እባክዎ ተጨማሪ የክፍያ ጥያቄ ከማስተላለፍዎ በፊት ${remainingMins} ደቂቃ ይጠብቁ!` });
            return;
        }

        let currentWalletBal = await runWithUserWalletLock(cleanUserId, async () => {
            return ensureUserWalletInMemory(cleanUserId);
        });

        if (isWithdraw) {
            const debitResult = await debitWalletBalanceIfSufficient(
                cleanUserId,
                parsedAmount,
                'withdraw_hold',
                null,
                `Socket withdrawal hold ${parsedAmount}`
            );
            if (!debitResult.ok) {
                socket.emit('financialError', { message: "⚠️ በቂ ቀሪ ሂሳብ የለዎትም!" });
                return;
            }
            currentWalletBal = debitResult.balance;
            socket.emit('updateBalance', { balance: currentWalletBal });
        }

        userLastRequestTimeMap[cleanUserId] = nowTime;

        let requestId = 'req_' + socket.id.substring(0, 5) + '_' + Math.floor(Math.random() * 1000000) + '_' + Date.now();
        let requestTimeStr = new Date().toLocaleString('en-US', { timeZone: 'Africa/Addis_Ababa' });

        const reqRecord = {
            userId: cleanUserId,
            chatId: telegramChatId || cleanUserId,
            type: normalizedType,
            amount: parsedAmount,
            username: username || 'ተጫዋች',
            phone: phone || null,
            receiptText: receipt || null,
            hasReceiptImage: false,
            socketId: socket.id,
            timestamp: Date.now(),
            requestTimeStr: requestTimeStr,
            status: 'pending'
        };

        pendingRequests[requestId] = reqRecord;
        await saveFinancialRequestToDb({ requestId, ...reqRecord });

        sendAdminFinancialRequest(requestId, normalizedType, parsedAmount, username, cleanUserId, currentWalletBal, phone, receipt);
        socket.emit('requestSubmitted', {
            success: true,
            message: "✅ ጥያቄዎ ለአድሚን ተልኳል!",
            balance: currentWalletBal,
            request: {
                id: requestId,
                type: normalizedType,
                amount: parsedAmount,
                status: 'pending',
                time: requestTimeStr
            }
        });
    });

    socket.on('disconnect', () => {
        const disconnectedUserId = socket.data && socket.data.userId ? String(socket.data.userId).trim() : null;
        connectedRealPlayers = connectedRealPlayers.filter(id => id !== socket.id);
        onlineRealUsers = onlineRealUsers.filter(u => u.socketId !== socket.id);

        if (disconnectedUserId && ludoLiveState && Array.isArray(ludoLiveState.players)) {
            const stillOnline = onlineRealUsers.some(u => String(u.userId).trim() === disconnectedUserId);
            if (!stillOnline) {
                let changed = false;
                ludoLiveState.players.forEach(pl => {
                    if (pl && pl.isReal && String(pl.userId).trim() === disconnectedUserId && !pl.autoPilot) {
                        pl.autoPilot = true;
                        changed = true;
                    }
                });
                if (changed) {
                    ludoLiveState.version = (Number(ludoLiveState.version) || 1) + 1;
                    broadcastLudoStateToAll(true);
                }
            }
        }

        if (!globalRoom.gameActive) {
            delete globalRoom.playerRoundCards[socket.id];
        }
        delete globalRoom.playerTemporaryCards[socket.id];

        refreshTakenCardsList(false);
        if (!globalRoom.gameActive) {
            updateRoomPlayersAndPot(true);
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log("AZ Server running on port " + PORT);
});
