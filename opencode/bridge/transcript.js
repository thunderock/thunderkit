// @ts-check
// The sessions oh-my-openagent reads, in OpenCode 1.x's shapes, built only from the 1.x events the bridge gives it
// (`events.js`): each session's info and status, and its messages with their parts in the order they happened. The
// bridge's client answers oh-my-openagent's session reads from here, as an OpenCode 1.x server answered them from its
// own storage; nothing is read from OpenCode 2's storage.

/** @typedef {{ id: string, sessionID: string, [key: string]: unknown }} V1Info */
/** @typedef {{ id: string, sessionID: string, messageID: string, type: string, [key: string]: unknown }} V1Part */
/** @typedef {{ info: V1Info, parts: V1Part[] }} V1Message */
/** @typedef {{ type: string, properties: Record<string, any> }} V1Event */

export function createTranscript() {
  /** @type {Map<string, Record<string, any>>} */
  const sessions = new Map();
  /** @type {Map<string, Map<string, V1Message>>} messages of each session, in the order they started */
  const messages = new Map();
  /** @type {Map<string, Record<string, any>>} statuses of sessions that are not idle */
  const statuses = new Map();

  /** @param {string} sessionID */
  const entries = (sessionID) => {
    let found = messages.get(sessionID);
    if (found === undefined) messages.set(sessionID, (found = new Map()));
    return found;
  };
  /** @param {string} sessionID @param {string} messageID @returns {V1Message} */
  const entry = (sessionID, messageID) => {
    const list = entries(sessionID);
    let found = list.get(messageID);
    if (found === undefined) list.set(messageID, (found = { info: { id: messageID, sessionID }, parts: [] }));
    return found;
  };
  /** @param {string} sessionID @param {string} messageID @param {string} partID */
  const partIndex = (sessionID, messageID, partID) => entries(sessionID).get(messageID)?.parts.findIndex((part) => part.id === partID) ?? -1;

  return {
    /**
     * Apply one 1.x event, as OpenCode 1.x stored what it published.
     * @param {V1Event} event
     */
    record(event) {
      const props = event.properties;
      switch (event.type) {
        case "session.created":
        case "session.updated":
          sessions.set(props.info.id, structuredClone(props.info));
          break;
        case "session.deleted":
          sessions.delete(props.info.id);
          messages.delete(props.info.id);
          statuses.delete(props.info.id);
          break;
        case "session.status":
          if (props.status?.type === "idle") statuses.delete(props.sessionID);
          else statuses.set(props.sessionID, structuredClone(props.status));
          break;
        case "message.updated":
          entry(props.info.sessionID, props.info.id).info = structuredClone(props.info);
          break;
        case "message.removed":
          entries(props.sessionID).delete(props.messageID);
          break;
        case "message.part.updated": {
          const part = structuredClone(props.part);
          const target = entry(part.sessionID, part.messageID);
          const index = target.parts.findIndex((existing) => existing.id === part.id);
          if (index === -1) target.parts.push(part);
          else target.parts[index] = part;
          break;
        }
        case "message.part.delta": {
          const index = partIndex(props.sessionID, props.messageID, props.partID);
          if (index === -1) break;
          const part = /** @type {Record<string, any>} */ (entry(props.sessionID, props.messageID).parts[index]);
          part[props.field] = `${part[props.field] ?? ""}${props.delta}`;
          break;
        }
        case "message.part.removed": {
          const index = partIndex(props.sessionID, props.messageID, props.partID);
          if (index !== -1) entry(props.sessionID, props.messageID).parts.splice(index, 1);
          break;
        }
        default:
          break;
      }
    },
    /** @param {string} sessionID */
    session: (sessionID) => structuredClone(sessions.get(sessionID)),
    sessions: () => [...sessions.values()].map((info) => structuredClone(info)),
    /** Whether any event of the session was seen. @param {string} sessionID */
    knows: (sessionID) => sessions.has(sessionID) || messages.has(sessionID),
    /** @param {string} sessionID @returns {V1Message[]} */
    messages: (sessionID) => [...(messages.get(sessionID)?.values() ?? [])].map((message) => structuredClone(message)),
    /** @param {string} sessionID @param {string} messageID */
    message: (sessionID, messageID) => structuredClone(messages.get(sessionID)?.get(messageID)),
    /** The statuses of sessions that are not idle, keyed by session, as OpenCode 1.x listed them. */
    statuses: () => Object.fromEntries([...statuses].map(([id, status]) => [id, structuredClone(status)])),
  };
}

/** @typedef {ReturnType<typeof createTranscript>} Transcript */
