import { Wallet, verifyMessage } from 'ethers';
import { defaultRelayUrls, joinRoom } from 'trystero';
import {
  createExternalIdentityStore,
  identityGossip,
  Physarum,
  type Identity,
  type PhysarumRoom,
  type RoomActionContext,
  type SignatureResponsePayload,
} from '@physarum/core';
import { mountGossipGraph } from './gossip_graph_mount';

const APP_ID = 'physarum-simple-chat';

const ROOM_ID = 'physarum-simple-chat-demo';
const CHAT_ACTION = 'simple_chat_v1';
const POLL_ACTION = 'simple_chat_poll_v1';
const POLL_RESPONSE_ACTION = 'simple_chat_poll_v1_R';
const SIGNATURE_ACTION = 'simple_chat_sig_v1';

type PollRequest = {
  targets: string[];
  question: string;
  options: string[];
};

type PollVote = {
  target: string;
  choiceIndex: number;
};

type SignatureRequestPayload = {
  targets: string[];
  payloadToSign: string;
  initiatorSignature: string;
  requestKey?: string;
  sourcePlayer?: string;
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing #${id}`);
  }
  return node as T;
}

function scrollActivity(): void {
  const feed = el<HTMLDivElement>('activity-feed');
  feed.scrollTop = feed.scrollHeight;
}

function appendLine(text: string): void {
  const feed = el<HTMLDivElement>('activity-feed');
  const line = document.createElement('div');
  line.className = 'activity-entry activity-line';
  line.textContent = text;
  feed.append(line);
  scrollActivity();
}

function appendPollSentCard(question: string, options: string[]): void {
  const feed = el<HTMLDivElement>('activity-feed');
  const card = document.createElement('div');
  card.className = 'activity-entry poll-chat-card poll-chat-card--sent';
  const badge = document.createElement('span');
  badge.className = 'poll-badge';
  badge.textContent = 'Poll sent';
  const q = document.createElement('p');
  q.className = 'poll-question';
  q.textContent = question;
  const ul = document.createElement('ul');
  ul.className = 'poll-options-readonly';
  for (const opt of options) {
    const li = document.createElement('li');
    li.textContent = opt;
    ul.append(li);
  }
  card.append(badge, q, ul);
  feed.append(card);
  scrollActivity();
}

function appendIncomingPollCard(
  fromLabel: string,
  question: string,
  options: string[],
  submitVote: (choiceIndex: number) => void
): void {
  const feed = el<HTMLDivElement>('activity-feed');
  const card = document.createElement('div');
  card.className = 'activity-entry poll-chat-card';
  const group = `poll-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

  const badge = document.createElement('span');
  badge.className = 'poll-badge';
  badge.textContent = 'Poll';

  const from = document.createElement('div');
  from.className = 'poll-from';
  const strong = document.createElement('strong');
  strong.textContent = fromLabel;
  from.append('From ', strong);

  const q = document.createElement('p');
  q.className = 'poll-question';
  q.textContent = question;

  const optsWrap = document.createElement('div');
  optsWrap.className = 'poll-options';
  options.forEach((opt, i) => {
    const lab = document.createElement('label');
    lab.className = 'poll-opt';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = group;
    input.value = String(i);
    if (i === 0) {
      input.checked = true;
    }
    const span = document.createElement('span');
    span.textContent = opt;
    lab.append(input, span);
    optsWrap.append(lab);
  });

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'poll-submit';
  btn.textContent = 'Submit vote';
  btn.addEventListener('click', () => {
    const picked = optsWrap.querySelector<HTMLInputElement>(
      'input[type="radio"]:checked'
    );
    const choiceIndex = picked ? Number(picked.value) : 0;
    submitVote(choiceIndex);
    card.classList.add('poll-disabled');
    const done = document.createElement('div');
    done.className = 'poll-done';
    done.textContent = `You voted: ${options[choiceIndex] ?? choiceIndex}`;
    card.append(done);
  });

  card.append(badge, from, q, optsWrap, btn);
  feed.append(card);
  scrollActivity();
}

function promptSignatureInActivity(
  requestorLabel: string,
  payloadToSign: string
): Promise<boolean> {
  return new Promise((resolve) => {
    const feed = el<HTMLDivElement>('activity-feed');
    const card = document.createElement('div');
    card.className = 'activity-entry sig-chat-card';

    let settled = false;
    const finish = (accepted: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(accepted);
    };

    const badge = document.createElement('span');
    badge.className = 'sig-badge';
    badge.textContent = 'Signature request';

    const from = document.createElement('div');
    from.className = 'sig-from';
    const strong = document.createElement('strong');
    strong.textContent = requestorLabel;
    from.append('Request from ', strong);

    const prompt = document.createElement('p');
    prompt.className = 'sig-prompt';
    prompt.textContent =
      'If you accept, your key will sign the exact text below:';

    const payload = document.createElement('div');
    payload.className = 'sig-payload';
    payload.textContent = payloadToSign;

    const actions = document.createElement('div');
    actions.className = 'sig-actions';

    const btnSign = document.createElement('button');
    btnSign.type = 'button';
    btnSign.className = 'sig-btn-sign';
    btnSign.textContent = 'Sign';

    const btnDecline = document.createElement('button');
    btnDecline.type = 'button';
    btnDecline.className = 'sig-btn-decline';
    btnDecline.textContent = 'Decline';

    btnSign.addEventListener('click', () => {
      card.classList.add('sig-done');
      actions.remove();
      const note = document.createElement('p');
      note.className = 'sig-done-note';
      note.textContent = 'Accepted — submitting signature…';
      card.append(note);
      finish(true);
    });

    btnDecline.addEventListener('click', () => {
      card.classList.add('sig-done');
      actions.remove();
      const note = document.createElement('p');
      note.className = 'sig-done-note';
      note.textContent = 'You declined. No signature was sent.';
      card.append(note);
      finish(false);
    });

    actions.append(btnSign, btnDecline);
    card.append(badge, from, prompt, payload, actions);
    feed.append(card);
    scrollActivity();
  });
}

function setupToolTabs(): void {
  const spec = [
    ['tab-send', 'panel-send'],
    ['tab-poll', 'panel-poll'],
    ['tab-sig', 'panel-sig'],
  ] as const;
  const buttons = spec.map(([tid]) => el<HTMLButtonElement>(tid));
  const panels = spec.map(([, pid]) => el(pid));
  const activate = (index: number): void => {
    buttons.forEach((btn, i) => {
      const on = i === index;
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      panels[i].classList.toggle('tab-panel--active', on);
    });
  };
  buttons.forEach((btn, i) => {
    btn.addEventListener('click', () => activate(i));
  });
}

function setStatus(text: string): void {
  el('status').textContent = text;
}

function listRoomPeers(
  room: PhysarumRoom,
  selfKey: string,
  physarum: Physarum
): { trysteroId: string; identity: Identity | null }[] {
  const out: { trysteroId: string; identity: Identity | null }[] = [];
  for (const trysteroId of Object.keys(room.getPeers())) {
    const id = physarum.getIdentityForPeer(trysteroId);
    if (id?.idPublicKey === selfKey) {
      continue;
    }
    out.push({ trysteroId, identity: id });
  }
  return out;
}

function refreshRoomPresence(
  room: PhysarumRoom | undefined,
  identity: Identity,
  physarum: Physarum
): void {
  const trysteroPeerCount = room ? Object.keys(room.getPeers()).length : 0;
  setStatus(`Connected · peers in room: ${trysteroPeerCount}`);

  el('self-name').textContent = identity.name ?? '(no name)';
  el('self-key').textContent = identity.idPublicKey;

  const peers = room
    ? listRoomPeers(room, identity.idPublicKey, physarum)
    : [];
  const peerList = el('peer-list');
  const peerEmpty = el('peer-empty');
  const peerPresence = el('peer-presence');

  peerPresence.textContent =
    peers.length === 0
      ? '· no other identities yet'
      : `· ${peers.length} other ${peers.length === 1 ? 'peer' : 'peers'}`;

  peerEmpty.hidden = peers.length > 0;
  peerList.replaceChildren();

  for (const { trysteroId, identity: peerId } of peers) {
    const li = document.createElement('li');
    if (peerId) {
      const nameSpan = document.createElement('span');
      nameSpan.className = 'peer-name';
      nameSpan.textContent = peerId.name ?? 'Anonymous';
      const key = document.createElement('code');
      key.className = 'peer-key';
      key.textContent = peerId.idPublicKey;
      li.append(nameSpan, key);
    } else {
      const pending = document.createElement('span');
      pending.className = 'peer-pending';
      pending.textContent = `Identity pending… (session ${trysteroId.slice(0, 8)}…)`;
      li.append(pending);
    }
    peerList.append(li);
  }
}

function peerPublicKeys(
  room: PhysarumRoom,
  selfKey: string,
  physarum: Physarum
): string[] {
  const keys: string[] = [];
  for (const p of listRoomPeers(room, selfKey, physarum)) {
    if (p.identity) {
      keys.push(p.identity.idPublicKey);
    }
  }
  return keys;
}

function shortAddr(key: string): string {
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function peerLabelForKey(
  publicKey: string,
  room: PhysarumRoom,
  physarum: Physarum
): string {
  for (const trysteroId of Object.keys(room.getPeers())) {
    const id = physarum.getIdentityForPeer(trysteroId);
    if (id?.idPublicKey === publicKey) {
      return id.name ?? shortAddr(publicKey);
    }
  }
  return shortAddr(publicKey);
}

const identityStore = createExternalIdentityStore(APP_ID);

function main(): void {
  const joinBtn = el<HTMLButtonElement>('join');
  const nameInput = el<HTMLInputElement>('name');

  joinBtn.addEventListener('click', async () => {
    const name = nameInput.value.trim() || 'Anonymous';
    joinBtn.disabled = true;
    setStatus('Generating identity and joining…');

    const wallet = Wallet.createRandom();
    const identity: Identity = {
      idPublicKey: wallet.address,
      name,
    };

    const physarum = new Physarum({
      appId: APP_ID,
      turnConfig: [],
      joinRoom,
      getPublicIdentity: () => identity,
      currentIdentity: identity,
      identityStore,
      protocols: { identityGossip: identityGossip() },
      sign: (payload) => wallet.signMessage(payload),
      verify: (signature, payload, publicKey) => {
        try {
          const recovered = verifyMessage(payload, signature);
          return recovered.toLowerCase() === publicKey.toLowerCase();
        } catch {
          return false;
        }
      },
    });

    const room = physarum.joinRoom(ROOM_ID);
    if (!room) {
      setStatus('Failed to attach room.');
      joinBtn.disabled = false;
      return;
    }

    const action = room.makeAction<{ text: string }>(CHAT_ACTION);
    if (!action) {
      setStatus('Could not create chat action.');
      joinBtn.disabled = false;
      return;
    }

    const [sendChat, receiveChat] = action;

    receiveChat((data, { originIdentity }) => {
      const who = originIdentity.name ?? originIdentity.idPublicKey.slice(0, 8);
      appendLine(`${who}: ${data.text}`);
    });

    const poll = room.makePeerResponseAction<PollRequest, PollVote>(
      POLL_ACTION,
      POLL_RESPONSE_ACTION
    );
    if (!poll) {
      setStatus('Could not create poll actions.');
      joinBtn.disabled = false;
      return;
    }

    const {
      sendRoomAction: sendPoll,
      receiveRoomAction: receivePoll,
      sendRespondRoomAction: sendPollVote,
      receiveResponseRoomAction: receivePollVotes,
    } = poll;

    let lastPollOptionsSent: string[] = [];

    receivePoll((data, { originIdentity }) => {
      if (!data.targets.includes(identity.idPublicKey)) {
        return;
      }
      const fromLabel =
        originIdentity.name ?? shortAddr(originIdentity.idPublicKey);
      const fromKey = originIdentity.idPublicKey;
      appendIncomingPollCard(
        fromLabel,
        data.question,
        data.options,
        (choiceIndex) => {
          sendPollVote({ target: fromKey, choiceIndex });
        }
      );
    });

    receivePollVotes((data, { originIdentity: voter }) => {
      if (data.target !== identity.idPublicKey) {
        return;
      }
      const label =
        lastPollOptionsSent[data.choiceIndex] ?? String(data.choiceIndex);
      const who = voter.name ?? shortAddr(voter.idPublicKey);
      appendLine(`[poll] ${who} voted: ${label}`);
    });

    const sig = room.makePeerSignatureAction<
      SignatureRequestPayload,
      SignatureResponsePayload
    >(SIGNATURE_ACTION);
    if (!sig) {
      setStatus('Could not create signature action.');
      joinBtn.disabled = false;
      return;
    }

    sig.installVerifyFunction(
      async (data: SignatureRequestPayload, context: RoomActionContext) => {
        const requestorLabel =
          context.originIdentity.name ??
          shortAddr(context.originIdentity.idPublicKey);
        const accepted = await promptSignatureInActivity(
          requestorLabel,
          data.payloadToSign
        );
        if (!accepted) {
          return 'Declined to sign';
        }
        appendLine(
          `[sig] You signed "${data.payloadToSign}" (requested by ${requestorLabel})`
        );
      }
    );

    room.onPeerJoin(() =>
      refreshRoomPresence(room, identity, physarum)
    );
    room.onPeerLeave(() =>
      refreshRoomPresence(room, identity, physarum)
    );
    refreshRoomPresence(room, identity, physarum);
    setInterval(
      () => refreshRoomPresence(room, identity, physarum),
      2000
    );

    el('join-panel').hidden = true;
    el('chat-panel').hidden = false;
    el('gossip-panel').hidden = false;

    mountGossipGraph(el('gossip-graph-root'), {
      roomId: ROOM_ID,
      identityStore,
      currentIdentity: identity,
    });

    appendLine('Connected. Say hi!');

    const msgInput = el<HTMLInputElement>('message');
    const sendBtn = el<HTMLButtonElement>('send');

    const send = (): void => {
      const text = msgInput.value.trim();
      if (!text) {
        return;
      }
      void sendChat({ text });
      appendLine(`${name} (you): ${text}`);
      msgInput.value = '';
    };

    sendBtn.addEventListener('click', send);
    msgInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        send();
      }
    });

    const pollQuestion = el<HTMLInputElement>('poll-question');
    const pollOptionsInput = el<HTMLInputElement>('poll-options');
    el<HTMLButtonElement>('poll-send').addEventListener('click', () => {
      const question = pollQuestion.value.trim();
      const raw = pollOptionsInput.value.trim();
      if (!question || !raw) {
        appendLine('[poll] Add a question and at least one option.');
        return;
      }
      const options = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (options.length < 1) {
        appendLine('[poll] Need at least one option.');
        return;
      }
      const targets = peerPublicKeys(
        room,
        identity.idPublicKey,
        physarum
      );
      if (targets.length === 0) {
        appendLine('[poll] No other peers in the room yet.');
        return;
      }
      lastPollOptionsSent = options;
      sendPoll({ targets, question, options });
      appendPollSentCard(question, options);
    });

    const sigPayloadInput = el<HTMLInputElement>('sig-payload');
    const sigRequestBtn = el<HTMLButtonElement>('sig-request');

    sigRequestBtn.addEventListener('click', async () => {
      const payloadToSign = sigPayloadInput.value.trim();
      if (!payloadToSign) {
        appendLine('[sig] Enter text to sign.');
        return;
      }
      const targets = peerPublicKeys(
        room,
        identity.idPublicKey,
        physarum
      );
      if (targets.length === 0) {
        appendLine('[sig] No other peers in the room yet.');
        return;
      }
      sigRequestBtn.disabled = true;
      try {
        const initiatorSignature = await wallet.signMessage(payloadToSign);
        appendLine(`[sig] Requesting signatures for: ${payloadToSign}`);
        const record = await sig.sendSignatureRequest(
          {
            targets,
            payloadToSign,
            initiatorSignature,
          },
          { timeoutMs: 20_000 }
        );
        for (const targetKey of targets) {
          const resp = record[targetKey];
          const label = shortAddr(targetKey);
          if (!resp) {
            appendLine(`[sig] ${label}: (no response)`);
            continue;
          }
          if (resp.status === 'ok' && resp.signature) {
            const who = peerLabelForKey(targetKey, room, physarum);
            appendLine(
              `[sig] ${who} signed your request (${shortAddr(targetKey)}).`
            );
            const recovered = verifyMessage(payloadToSign, resp.signature);
            const ok = recovered.toLowerCase() === targetKey.toLowerCase();
            appendLine(
              `[sig] ${label}: ok · sig ${resp.signature.slice(0, 18)}… · verify ${ok ? 'match' : 'mismatch'}`
            );
          } else {
            appendLine(
              `[sig] ${label}: ${resp.status}${resp.error ? ` — ${resp.error}` : ''}`
            );
          }
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        appendLine(`[sig] Error: ${msg}`);
      } finally {
        sigRequestBtn.disabled = false;
      }
    });

    msgInput.focus();
  });
}

setupToolTabs();
void main();
