import * as crypto from 'crypto';
import {
  decryptPollVote,
  getKeyAuthor,
  jidNormalizedUser,
  proto,
  WAMessage,
  WAMessageKey,
} from '@whiskeysockets/baileys';

export interface PollOptionLike {
  id: string;
  label: string;
}

export function extractPollUpdateMessage(
  rawMessage: any,
): proto.Message.IPollUpdateMessage | null {
  if (!rawMessage) return null;

  const unwrapped =
    rawMessage.ephemeralMessage?.message ||
    rawMessage.viewOnceMessage?.message ||
    rawMessage.viewOnceMessageV2?.message ||
    rawMessage;

  return unwrapped?.pollUpdateMessage || null;
}

/**
 * Decrypts a Baileys v7 pollUpdateMessage vote across PN and LID JID variants
 * and resolves the selected option from the poll options list.
 */
export function resolvePollVoteSelection<T extends PollOptionLike>(params: {
  pollUpdate: proto.Message.IPollUpdateMessage;
  pollCreationMsg: WAMessage;
  incomingKey: WAMessageKey;
  meId?: string;
  meLid?: string;
  options: T[];
}): { matchedOption: T | null; isUnvote: boolean; error?: string } {
  const { pollUpdate, pollCreationMsg, incomingKey, meId, meLid, options } = params;

  const pollEncKey = pollCreationMsg.message?.messageContextInfo?.messageSecret;
  const creationMsgKey = pollUpdate.pollCreationMessageKey || pollCreationMsg.key;
  const pollMsgId = creationMsgKey?.id;

  if (!pollEncKey || !pollMsgId || !pollUpdate.vote) {
    return {
      matchedOption: null,
      isUnvote: false,
      error: 'Missing poll encryption secret, poll message ID, or encrypted vote payload',
    };
  }

  const meIdNormalized = meId ? jidNormalizedUser(meId) : '';
  const meLidNormalized = meLid ? jidNormalizedUser(meLid) : '';

  const creatorCandidates = Array.from(
    new Set(
      [
        meIdNormalized,
        meLidNormalized,
        creationMsgKey ? getKeyAuthor(creationMsgKey, meIdNormalized || 'me') : '',
      ].filter(Boolean),
    ),
  );

  const rawParticipant = incomingKey.participant
    ? jidNormalizedUser(incomingKey.participant)
    : '';
  const rawParticipantAlt = (incomingKey as any).participantAlt
    ? jidNormalizedUser((incomingKey as any).participantAlt)
    : '';
  const rawRemote = incomingKey.remoteJid
    ? jidNormalizedUser(incomingKey.remoteJid)
    : '';

  const voterCandidates = Array.from(
    new Set(
      [
        getKeyAuthor(incomingKey, meIdNormalized || 'me'),
        rawParticipant,
        rawParticipantAlt,
        incomingKey.fromMe ? meIdNormalized : '',
        incomingKey.fromMe ? meLidNormalized : '',
        rawRemote,
      ].filter(Boolean),
    ),
  );

  let decryptedVote: proto.Message.PollVoteMessage | null = null;
  let lastErr: any = null;

  for (const pollCreatorJid of creatorCandidates) {
    for (const voterJid of voterCandidates) {
      try {
        decryptedVote = decryptPollVote(pollUpdate.vote, {
          pollEncKey,
          pollCreatorJid,
          pollMsgId,
          voterJid,
        });
        if (decryptedVote) break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (decryptedVote) break;
  }

  if (!decryptedVote) {
    return {
      matchedOption: null,
      isUnvote: false,
      error: lastErr?.message || 'Unable to decrypt poll vote',
    };
  }

  const selectedHashes = (decryptedVote.selectedOptions || []).map((optBytes) =>
    Buffer.from(optBytes).toString('hex'),
  );

  if (selectedHashes.length === 0) {
    return { matchedOption: null, isUnvote: true };
  }

  // Match decrypted SHA-256 option digest against configured menu options
  for (const opt of options) {
    const optionHash = crypto
      .createHash('sha256')
      .update(Buffer.from(opt.label))
      .digest('hex');
    if (selectedHashes.includes(optionHash)) {
      return { matchedOption: opt, isUnvote: false };
    }
  }

  return { matchedOption: null, isUnvote: false };
}
