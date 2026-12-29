// sim/referee/inMemoryDriver.cjs — In-memory storage/driver shim for @screeps/engine@4.4.4.
// Loaded via process.env.DRIVER_MODULE before requiring @screeps/engine/src/processor.js.

const EventEmitter = require("events");
const _ = require("lodash");
const common = require("@screeps/common");

const world = { objects: {}, nextId: 1 };

function setDotPath(obj, path, value) {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function getDotPath(obj, path) {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    if (cur == null) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function applyUpdate(target, data) {
  if (!target || !data) return;
  for (const k in data) {
    const v = data[k];
    if (k.includes(".")) {
      setDotPath(target, k, v);
    } else if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      !(v instanceof Date) &&
      target[k] &&
      typeof target[k] === "object" &&
      !Array.isArray(target[k])
    ) {
      _.merge(target[k], v);
    } else {
      target[k] = v;
    }
  }
}

function bulk() {
  // Real @screeps/driver mutates `obj` in place on bulk.update (which _add-fatigue.js
  // and set-public.js rely on: e.g. 1R/1M moving on plain must have fatigue=0 after tick).
  return {
    update(obj, data) {
      if (!obj || !data) return;
      const target = typeof obj === "object" ? obj : world.objects[obj];
      if (!target) return;
      applyUpdate(target, data);
      if (target._id && world.objects[target._id] && world.objects[target._id] !== target) {
        applyUpdate(world.objects[target._id], data);
      }
    },
    insert(data, id) {
      const copy = _.cloneDeep(data);
      const newId = id || copy._id || "n" + world.nextId++;
      copy._id = newId;
      world.objects[newId] = copy;
      return newId;
    },
    remove(id) {
      const key = typeof id === "object" && id ? id._id : id;
      delete world.objects[key];
    },
    inc(obj, k, v) {
      const target = typeof obj === "object" ? obj : world.objects[obj];
      if (!target) return;
      if (k.includes(".")) {
        setDotPath(target, k, (getDotPath(target, k) || 0) + v);
      } else {
        target[k] = (target[k] || 0) + v;
      }
      if (target._id && world.objects[target._id] && world.objects[target._id] !== target) {
        const wTarget = world.objects[target._id];
        if (k.includes(".")) {
          setDotPath(wTarget, k, (getDotPath(wTarget, k) || 0) + v);
        } else {
          wTarget[k] = (wTarget[k] || 0) + v;
        }
      }
    },
    addToSet() {},
    pull() {},
    execute() {
      return Promise.resolve();
    },
  };
}

function resetWorld(objects) {
  world.objects = {};
  world.lastEventLog = [];
  // Keep world.nextId monotonically increasing so newly spawned objects across ticks
  // in --engine reference never collide on ID "n1".
  if (objects) {
    for (const k of Object.keys(objects)) {
      world.objects[k] = objects[k];
    }
  }
}

const config = new EventEmitter();
config.engine = config;
config.historyChunkSize = 1e9;
config.common = common.configManager.config.common;

module.exports = {
  world,
  resetWorld,
  constants: common.configManager.config.common.constants,
  strongholds: common.configManager.config.common.strongholds,
  config: {
    engine: config,
    emit() {},
    on() {},
    historyChunkSize: 1e9,
    common: common.configManager.config.common,
  },
  connect() {
    // Never resolves so processor.js's background queue loop never starts.
    return new Promise(() => {});
  },
  queue: {},
  bulkObjectsWrite: bulk,
  bulkUsersWrite: bulk,
  bulkFlagsWrite: bulk,
  bulkUsersPowerCreeps: bulk,
  bulkTransactionsWrite: bulk,
  bulkUsersMoney: bulk,
  bulkUsersResources: bulk,
  bulkMarketOrders: bulk,
  bulkMarketIntershardOrders: bulk,
  getRoomStatsUpdater() {
    return { inc() {}, save() {} };
  },
  mapViewSave() {},
  saveRoomEventLog(_roomName, eventLog) {
    try {
      if (typeof eventLog === "string") world.lastEventLog = JSON.parse(eventLog);
      else if (Array.isArray(eventLog)) world.lastEventLog = eventLog;
      else world.lastEventLog = [];
    } catch {
      world.lastEventLog = [];
    }
  },
  activateRoom() {},
  saveRoomInfo() {},
  roomsStatsSave() {},
  terminalNodes: {
    findNodePosition() {
      return null;
    },
    getBlockerPositions() {
      return [];
    },
  },
  addRoomToUser() {},
  removeRoomFromUser() {},
  history: { saveTick() {}, upload() {} },
  sendNotification() {},
  pathFinder: {
    make() {},
    search() {
      return { path: [] };
    },
  },
};
