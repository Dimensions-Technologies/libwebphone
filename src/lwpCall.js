"use strict";

import * as JsSIP from "jssip";
import lwpUtils from "./lwpUtils";
import prettyMilliseconds from "pretty-ms";

export default class {
  constructor(libwebphone, session = null) {
    this._libwebphone = libwebphone;
    this._id = session
      ? session.data.lwpStreamId || lwpUtils.uuid()
      : lwpUtils.uuid();
    this._emit = this._libwebphone._callEvent;
    this._session = session;
    this._initProperties();
    this._initEventBindings();

    // Accept codecPreferences from config or session data
    this._codecPreferences = (session && session.data && session.data.codecPreferences)
      || (this._libwebphone._config && this._libwebphone._config.codecPreferences)
      || { audio: [], video: [] };

    // Attach SDP munging handler if session is present
    if (session && typeof session.on === 'function') {
      this._bindSession('sdp', (e) => {
        if (e.originator !== 'local') return;
        const prefs = this._codecPreferences || {};
        ['audio', 'video'].forEach(kind => {
          if (Array.isArray(prefs[kind]) && prefs[kind].length) {
            e.sdp = filterCodecsInSDP(e.sdp, kind, prefs[kind]);
          }
        });
      });
    }

    const callList = this._libwebphone.getCallList();
    if (!callList) {
      this._setPrimary();
    }

    this._emit("created", this);

    if (session) {
      this._timeUpdate();
    }

    if (this._autoAnswer) {
      // Emitted before answering so a host app can tell an auto-answered
      // call apart from a user-answered one - "answered" alone looks
      // identical to a button click - and log or render it accordingly.
      this._emit("autoanswer", this);
      this._takeFocusForAutoAnswer();
      this._warnThenAutoAnswer();
    }

    function filterCodecsInSDP(sdp, kind, allowed) {
      // allowed: array of codec names or full keys, e.g. ['opus/48000/2']
      // kind: 'audio' or 'video'
      // Returns munged SDP string
      const wantFull = allowed.map(s => String(s).toLowerCase());
      const wantName = allowed.map(s => String(s).split('/')[0].toLowerCase());
      // Find m-line
      const mLineRegex = new RegExp('(m=' + kind + ' \\d+ [A-Z/]+ )([0-9 ]+)\\r?\\n([\\s\\S]*?)(?=\\r?\\nm=|$)', 'gi');
        return sdp.replace(mLineRegex, (whole, pre, pts, body) => {
      // Map PT -> codec name/full
      const ptToName = {}, ptToFull = {};
      body.replace(/a=rtpmap:(\d+)\s+([A-Za-z0-9-]+)\/(\d+)(?:\/(\d+))?/g,
            (_, pt, name, rate, ch) => {
        const full = (name + '/' + rate + (ch ? ('/' + ch) : '')).toLowerCase();
        ptToName[pt] = name.toLowerCase();
        ptToFull[pt] = full;
            });
      // Map PT -> fmtp parameters, needed to resolve the association a wrapper
      // payload type (rtx, red) declares on the codec it carries.
      const ptToFmtp = {};
      body.replace(/a=fmtp:(\d+)[ \t]+(.*)/g, (_, pt, params) => {
        ptToFmtp[pt] = params;
            });
      const list = pts.trim().split(/\s+/);
      // Ancillaries always kept at end
      function isAnc(pt) {
            const n = ptToName[pt] || '';
            return /^(telephone-event|cn|rtx|red|ulpfec)$/i.test(n);
      }
      // Keep ONLY preferred payloads (by full key or by name), plus ancillaries
      const keptPreferred = [], keptAnc = [];
      for (let i = 0; i < list.length; i++) {
            const pt = list[i];
            const full = ptToFull[pt];
            const name = ptToName[pt];
            if (isAnc(pt)) { keptAnc.push(pt); continue; }
            if (!full && !name) continue;
            const fullRank = wantFull.indexOf(full);
            const nameRank = wantName.indexOf(name);
            if (fullRank !== -1 || nameRank !== -1) {
        // Rank by position in the configured list, preferring an exact
        // "name/rate/channels" match over a bare name match, so the offer
        // follows the documented preference order rather than the order the
        // browser happened to generate.
        keptPreferred.push({ pt: pt, rank: fullRank !== -1 ? fullRank : nameRank });
            }
      }
      if (!keptPreferred.length) return whole; // fallback: keep original
      // Stable sort (guaranteed by the language), so payload types matching the
      // same preference entry keep the browser's relative order.
      keptPreferred.sort((a, b) => a.rank - b.rank);
      const orderedPreferred = keptPreferred.map(entry => entry.pt);

      // An ancillary is not a codec choice, but rtx and red are wrappers: rtx
      // retransmits another payload type ("apt=<pt>") and red encapsulates the
      // payload types listed in its fmtp ("<pt>/<pt>"). Keeping one after its
      // target has been filtered out leaves the reference dangling, which makes
      // the offer self-inconsistent and can be rejected by strict far ends.
      // telephone-event, cn and ulpfec declare no association, so they always stay.
      const survives = {};
      orderedPreferred.forEach(pt => { survives[pt] = true; });
      const isRtx = pt => /^rtx$/i.test(ptToName[pt] || '');
      const referencedPts = pt => {
        const params = ptToFmtp[pt] || '';
        const apt = params.match(/(?:^|;)\s*apt\s*=\s*(\d+)/i);
        if (apt) {
          return [apt[1]];
        }
        // Only parse the "<pt>/<pt>" form for red itself - other ancillaries use
        // fmtp for unrelated values (telephone-event carries an event range).
        if (/^red$/i.test(ptToName[pt] || '')) {
          const carried = params.trim().match(/^\d+(?:\/\d+)*$/);
          if (carried) {
            return carried[0].split('/');
          }
        }
        return [];
      };
      const ancKeep = {};
      const resolveAnc = pt => {
        if (referencedPts(pt).every(ref => survives[ref])) {
          ancKeep[pt] = true;
          survives[pt] = true;
        }
      };
      // red before rtx, since an rtx payload type may be associated with red.
      keptAnc.filter(pt => !isRtx(pt)).forEach(resolveAnc);
      keptAnc.filter(isRtx).forEach(resolveAnc);
      const newPts = orderedPreferred.concat(keptAnc.filter(pt => ancKeep[pt]));
      // Filter attribute lines to only the kept PTs
      const keep = {};
      for (let k = 0; k < newPts.length; k++) keep[newPts[k]] = true;
            const filteredBody = body.split(/\r?\n/).filter(line => {
            // NB: only rtpmap/fmtp/rtcp-fb are keyed by payload type. The
            // number after "a=extmap:" is an RTP header-extension ID from a
            // different namespace, so extmap lines must never be filtered
            // against the kept payload types.
            const m = line.match(/^a=(rtpmap|fmtp|rtcp-fb):(\d+)/);
            if (!m) return true;
            return !!keep[m[2]];
      }).join("\r\n");
      return pre + newPts.join(' ') + "\r\n" + filteredBody;
        });
    }
  }

  _shouldAutoAnswer() {
    const autoAnswer = this._config.autoAnswer || {};

    if (!autoAnswer.enabled) {
      return false;
    }

    if (this.getDirection() != "terminating") {
      return false;
    }

    if (autoAnswer.onlyWhenIdle && this._hasOtherEstablishedCall()) {
      return false;
    }

    const answerAfterZero = /(^|[;,<\s])answer-after\s*=\s*"?0"?\s*($|[;,>])/i;
    const alertAutoAnswer = /(^|[;,<\s])info\s*=\s*"?alert-autoanswer"?\s*($|[;,>])/i;

    const matches = (values, patterns) =>
      values.some((value) => patterns.some((pattern) => pattern.test(value)));

    return (
      matches(this.getCallInfo(), [answerAfterZero]) ||
      matches(this.getAlertInfo(), [answerAfterZero, alertAutoAnswer])
    );
  }

  _hasOtherEstablishedCall() {
    const callList = this._libwebphone.getCallList();

    if (!callList) {
      return false;
    }

    return callList
      .getCalls()
      .some((call) => call !== this && call.isEstablished());
  }

  _warnThenAutoAnswer() {
    const answerIfStillAnswerable = () => {
      if (!this.isInProgress() || this.isEnded()) {
        this._emit("autoanswer.abandoned", this);

        return;
      }

      this.answer();
    };

    const audioContext = this._libwebphone.getAudioContext();
    let warning = null;

    if (audioContext) {
      try {
        warning = audioContext.playAutoAnswerWarning();
      } catch (error) {
        this._emit("error", this, error);
      }
    }

    if (!warning) {
      answerIfStillAnswerable();

      return;
    }

    Promise.resolve(warning)
      .catch((error) => {
        this._emit("error", this, error);
      })
      .then(answerIfStillAnswerable);
  }

  /**
   * Mirrors what a desk phone does when an intercom/paging call answers
   * itself: whatever you were talking to goes on hold first, and the
   * auto-answered call takes over as the active call.
   *
   * Both halves are needed. Without the hold, the previous call is left
   * live - the user's mic feeds both far ends and the page plays mixed
   * over the conversation. Without the promotion the auto-answered call
   * would answer with its own media elements still disconnected (only
   * _setPrimary() connects them), i.e. audible to the caller but not to
   * the user - lwpCallList.addCall() deliberately does not promote a new
   * call over an active one, since an ordinary call merely ringing in the
   * background must not steal focus.
   */
  _takeFocusForAutoAnswer() {
    const callList = this._libwebphone.getCallList();

    if (!callList) {
      return;
    }

    const conference = this._libwebphone.getConference();

    if (conference && conference.isActive()) {
      // Held as a unit rather than leg by leg, the same way switching
      // focus away from a conference does - the other parties would
      // otherwise be left live and audible to each other. No-ops if focus
      // had already moved away from it, which holds it too.
      conference.hold();
    }

    callList.getCalls().forEach((call) => {
      // Conference legs are covered by conference.hold() above; holding
      // them individually here would only fight it.
      if (call === this || call.isInConference()) {
        return;
      }

      if (call.isEstablished() && !call.isOnHold()) {
        call.hold();
      }
    });

    // Everything answerable is already held by now, so the demotion this
    // triggers re-holds nothing; it runs for the stream disconnect and the
    // promoted/demoted events every other module renders from.
    callList.switchCall(this.getId());
  }

  getId() {
    return this._id;
  }

  hasSession() {
    return this._session != null;
  }

  hasPeerConnection() {
    const session = this._getSession();

    return session && session.connection;
  }

  getPeerConnection() {
    if (this.hasPeerConnection()) {
      return this._getSession().connection;
    }
  }

  isPrimary() {
    return this._primary;
  }

  isInConference() {
    return this._conferenceActive;
  }

  /**
   * The active conference's GUID (shared by every call currently in the
   * same conference, including ones added later), or null when this call
   * isn't in one. See lwpConference.getConferenceId().
   */
  getConferenceId() {
    return this._conferenceId;
  }

  getRemoteAudio() {
    return this._streams.remote.elements.audio;
  }

  getRemoteVideo() {
    return this._streams.remote.elements.video;
  }

  getLocalAudio() {
    return this._streams.local.elements.audio;
  }

  getLocalVideo() {
    return this._streams.local.elements.video;
  }

  isInProgress() {
    if (this.hasSession()) {
      return this._getSession().isInProgress();
    }

    return false;
  }

  isEstablished() {
    if (this.hasSession()) {
      return this._getSession().isEstablished();
    }

    return false;
  }

  isEnded() {
    if (this.hasSession()) {
      return this._getSession().isEnded();
    }

    return false;
  }

  /**
   * Whether this call is alerting the user - not merely "inbound and not
   * yet established". An auto-answered call is about to answer itself, so
   * it never alerts: no ringtone (this gates the "ringing.started" emit in
   * _initProperties(), and lwpAudioContext's own ringer-queue
   * reconciliation), and no ringing overlay on the video canvas, which
   * gates on this too. Suppressing the event alone would have left the
   * bell flashing until the call connected.
   */
  isRinging() {
    return (
      this.getDirection() == "terminating" &&
      !this.isEstablished() &&
      !this._autoAnswer
    );
  }

  isInTransfer() {
    return this._inTransfer;
  }

  /**
   * True from the moment attendedTransferStart() marks this call as the
   * origin of an in-progress attended transfer until either
   * attendedTransfer() completes it or attendedTransferCancel() aborts it -
   * deliberately NOT cleared by losing primary (see attendedTransferStart()),
   * since the expected next step (the consultation call being placed and
   * taking over primary) does exactly that.
   */
  isAttendedTransferPending() {
    return this._attendedTransferPending;
  }

  getDirection() {
    if (this.hasSession()) {
      if (this._getSession().direction == "incoming") {
        return "terminating";
      } else {
        return "originating";
      }
    }

    return "originating";
  }

  /**
   * The raw Alert-Info header value(s) from the INVITE, in the order they
   * appeared - `["<alert-internal>"]` for a call the platform marked as
   * internal. Empty for an outbound call, or an inbound one without the
   * header.
   *
   * JsSIP has no grammar rule for Alert-Info, so it is stored unparsed
   * (Parser.js falls through to addHeader()) and comes back exactly as it was
   * on the wire, brackets and all. lwpAudioContext matches these against its
   * configured ringtone mappings - see getRingtoneForAlertInfo().
   */
  getAlertInfo() {
    const session = this._getSession();

    if (!session) {
      return [];
    }

    // Read once per call and cached: the INVITE never changes, and summary()
    // calls this on every render, which otherwise reached into JsSIP's
    // private _request each time.
    if (this._alertInfo === undefined) {
      const request = session._request;

      // Both JsSIP request shapes implement this - OutgoingRequest for a call
      // we placed, IncomingMessage for one we received - so the check is only
      // against _request being something else entirely.
      if (!request || typeof request.getHeaders != "function") {
        return [];
      }

      this._alertInfo = request.getHeaders("Alert-Info");
    }

    return this._alertInfo.slice();
  }

  /**
   * The raw Call-Info header value(s) from the INVITE, in the order they
   * appeared. Same shape and same caveats as getAlertInfo() - empty for an
   * outbound call, or an inbound one without the header.
   */
  getCallInfo() {
    const session = this._getSession();
    const request = session ? session._request : null;

    if (!request || typeof request.getHeaders != "function") {
      return [];
    }

    return request.getHeaders("Call-Info");
  }

  localIdentity(details = false) {
    const session = this._getSession();
    if (session) {
      if (details) {
        return session.local_identity;
      }
      const display_name = session.local_identity.display_name;
      const uri_user = session.local_identity.uri.user;

      if (display_name && display_name != uri_user) {
        return display_name + " (" + uri_user + ")";
      } else {
        return uri_user;
      }
    }
  }

  remoteIdentity(details = false) {
    const session = this._getSession();
    if (session) {
      if (details) {
        return session.remote_identity;
      }
      const display_name = session.remote_identity.display_name;
      const uri_user = session.remote_identity.uri.user;

      if (display_name && display_name != uri_user) {
        return display_name + " (" + uri_user + ")";
      } else {
        return uri_user;
      }
    }
  }

  /**
   * The caller identity the PBX asserted mid-call in the P-Asserted-Identity
   * header of an in-dialog UPDATE (e.g. on retrieving a call from park), or
   * null if none has arrived. The string form is the URI's user part only -
   * not remoteIdentity()'s "display_name (uri_user)" form; details returns
   * { display_name, uri_user }. Cleared when the call is destroyed.
   */
  remoteIdentityOverride(details = false) {
    if (!this._remoteIdentityOverride) {
      return null;
    }
    if (details) {
      return this._remoteIdentityOverride;
    }

    return this._remoteIdentityOverride.uri_user;
  }

  remoteURIUser() {
    const session = this._getSession();
    if (session) {
      return session._dialog._remote_uri.user;
    }
  }

  terminate() {
    if (this.hasSession()) {
      if (this.isEstablished()) {
        this.hangup();
      } else {
        this.cancel();
      }
    }
  }

  cancel() {
    if (this.hasSession()) {
      this._getSession().terminate();
    }
  }

  hangup() {
    if (this.hasSession()) {
      this._getSession().terminate();
    }
  }

  hold() {
    if (this.hasSession()) {
      this._getSession().hold();
    }
  }

  isOnHold(details = false) {
    let status = { local: false, remote: false };

    if (this.hasSession()) {
      status = this._getSession().isOnHold();
    }

    if (details) {
      return status;
    } else {
      return status.local || status.remote;
    }
  }

  unhold() {
    if (this.hasSession()) {
      this._getSession().unhold();
      // Also run here, not only from the "unhold" binding: JsSIP declines an
      // unhold (no event) while a re-offer is still in flight, and both
      // calls are idempotent. Both follow JsSIP's actual local hold state, so
      // a declined unhold leaves the encoder paused and the tracks disabled
      // (_updateStreams() would re-enable video JsSIP disabled for the hold).
      if (!this.isOnHold(true).local) {
        this._updateStreams();
      }
      this._syncAudioSenderActive();
    }
  }

  /**
   * Pauses the audio encoder while JsSIP considers this call locally held,
   * and resumes it otherwise. Driven from JsSIP's own hold state rather than
   * from whichever event happened to fire, so every caller (hold/unhold
   * events of either originator, unhold(), a sender added while held) lands
   * on the same answer.
   */
  _syncAudioSenderActive() {
    this._setAudioSenderActive(!this.isOnHold(true).local);
  }

  _setAudioSenderActive(active) {
    // Stops/resumes outbound RTP encoding without renegotiating SDP.
    // Without this, JsSIP's hold only changes SDP direction; the encoder keeps
    // running and the platform's jitter buffer accumulates audio for the
    // duration of the hold, producing a persistent delay on unhold.
    const peerConnection = this.getPeerConnection();
    if (!peerConnection) return;

    if (
      peerConnection.signalingState == "closed" ||
      peerConnection.connectionState == "closed"
    ) {
      return;
    }

    peerConnection.getSenders().forEach((sender) => {
      if (!sender.track || sender.track.kind !== "audio") return;
      try {
        const params = sender.getParameters();
        // No encodings means nothing negotiated yet to pause. Inventing one
        // ([{}]) only guarantees setParameters() rejects with
        // InvalidModificationError, since the encoding count can't change.
        if (!params.encodings || !params.encodings.length) {
          return;
        }
        if (params.encodings.every((enc) => enc.active === active)) {
          return;
        }
        params.encodings.forEach((enc) => {
          enc.active = active;
        });
        sender.setParameters(params).catch((e) => {
          this._emit("error", this, e);
        });
      } catch (e) {
        this._emit("error", this, e);
      }
    });
  }

  /**
   * @param {{audio: boolean, video: boolean}} options - The channels you want to mute
   */
  mute(options = { audio: true, video: true }) {
    if (this.hasSession()) {
      if (this.isInConference() && options.audio) {
        // The sender's audio track is a shared conference mix, not our mic -
        // toggling it (or JsSIP's own track.enabled mute) would silence us
        // for every other party at once. lwpConference owns the actual gain
        // node AND the mute state itself (not this call) - mute is a
        // conference-wide concept (one shared mic), and which lwpCall is
        // "primary"/focused can change mid-conference via switchLeg(), so
        // the state can't live on a single call instance without going
        // stale for the other leg. We just mirror the normal muted event so
        // existing UI keeps working unchanged.
        this._emit("conference.mute.changed", this, true);
        this._emit("muted", this, { audio: true, video: false });
        if (options.video) {
          this._getSession().mute({ video: true });
        }
      } else {
        this._getSession().mute(options);
      }
    }
  }

  /**
   * @param {{audio: boolean, video: boolean}} options - The channels you want to unmute
   */
  unmute(options = { audio: true, video: true }) {
    if (this.hasSession()) {
      if (this.isInConference() && options.audio) {
        this._emit("conference.mute.changed", this, false);
        this._emit("unmuted", this, { audio: true, video: false });
        if (options.video) {
          this._getSession().unmute({ video: true });
        }
      } else {
        this._getSession().unmute(options);
      }
    }
  }

  isMuted(details = false) {
    let status = { audio: false, video: false };

    if (this.hasSession()) {
      status = this._getSession().isMuted();

      if (this.isInConference()) {
        const conference = this._libwebphone.getConference();
        status.audio = conference ? conference.isMuted() : false;
      }
    }

    if (details) {
      return status;
    } else {
      return status.audio || status.video;
    }
  }

  transfer(target = null, autoHold = true) {
    if (this.hasSession()) {
      if (this.isInTransfer() || target) {
        const dialpad = this._libwebphone.getDialpad();

        this._inTransfer = false;

        if (!target && dialpad) {
          target = dialpad.getTarget(true);
        }

        if (target) {
          // A 2xx response to the REFER itself only means the request was
          // accepted for processing - it says nothing about whether the
          // transfer target actually answered. That's only known once the
          // far end sends a NOTIFY as the referred-to call progresses,
          // which is what the returned subscriber surfaces. Previously
          // this return value was discarded entirely, so nothing ever
          // found out whether a blind transfer actually succeeded - the
          // original call just sat there regardless of the outcome.
          const referSubscriber = this._getSession().refer(target);

          if (!referSubscriber) {
            // JsSIP's refer() returns false rather than a subscriber when the
            // session isn't in a state that can send one (not yet / no longer
            // confirmed) - treated as the REFER failing outright.
            if (autoHold) {
              this.unhold();
            }
            this._emit("transfer.failed", this, target);
            this._emit("transfer.complete", this, target);

            return;
          }

          referSubscriber.on("accepted", () => {
            // The referred-to call was answered - this leg's job is done,
            // the same way a desk phone releases itself once a blind
            // transfer connects.
            this._emit("transfer.confirmed", this, target);
            this.hangup();
          });

          referSubscriber.on("failed", () => {
            if (autoHold) {
              this.unhold();
            }
            this._emit("transfer.failed", this, target);
          });

          referSubscriber.on("requestFailed", () => {
            if (autoHold) {
              this.unhold();
            }
            this._emit("transfer.failed", this, target);
          });

          this._emit("transfer.started", this, target);
        } else {
          if (autoHold) {
            this.unhold();
          }

          this._emit("transfer.failed", this, target);
        }
        this._emit("transfer.complete", this, target);
      } else {
        this._inTransfer = true;

        if (autoHold) {
          this.hold();
        }

        this._emit("transfer.collecting", this);
      }
    }
  }

  /**
   * Marks this call as the origin of an attended transfer and holds it, so
   * the consultation call can be placed and dialed without first switching
   * the call list's focus to the session-less "New Call" placeholder -
   * lwpDialpad.dial() checks isAttendedTransferPending() the same way it
   * already does isInTransfer() for blind transfer(), and routes digits
   * typed while this call is still focused into its own target buffer
   * instead of sending them as DTMF into this (held, silent) call. No-ops
   * if there's no session, this is already in a conference, or a transfer
   * is already pending.
   */
  attendedTransferStart(autoHold = true) {
    if (
      !this.hasSession() ||
      this.isInConference() ||
      this.isAttendedTransferPending()
    ) {
      return false;
    }

    this._attendedTransferPending = true;

    if (autoHold) {
      this.hold();
    }

    this._emit("transfer.attended.collecting", this);

    return true;
  }

  /**
   * Aborts a pending attendedTransferStart() - typically before a
   * consultation call was dialed, or when the user retrieves this call while
   * consulting - clearing isAttendedTransferPending() and, if autoUnhold,
   * unholding this call again. Does not check for, or act on, a
   * consultation call that may already exist. No-ops (returns false) only if
   * no transfer is pending.
   */
  attendedTransferCancel(autoUnhold = true) {
    if (!this.isAttendedTransferPending()) {
      return false;
    }

    this._attendedTransferPending = false;

    if (autoUnhold) {
      this.unhold();
    }

    this._emit("transfer.attended.cancelled", this);

    return true;
  }

  /**
   * Completes an attended (consultative) transfer: bridges this call
   * (typically the original, held party) directly to targetCall (typically
   * the established consultation call) via a REFER carrying a Replaces
   * header for targetCall's dialog - RFC 3891 - rather than the plain
   * REFER blind transfer() uses. Once the referred party reaches
   * targetCall's far end and that dialog is actually replaced, both legs
   * on our side are superfluous and are hung up locally, mirroring how
   * transfer() releases itself once a blind transfer connects.
   */
  attendedTransfer(targetCall) {
    if (!this.hasSession() || !targetCall || !targetCall.hasSession()) {
      return false;
    }

    const target = targetCall.remoteIdentity(true).uri.toString();
    const referSubscriber = this._getSession().refer(target, {
      replaces: targetCall._getSession(),
    });

    if (!referSubscriber) {
      this._emit("transfer.failed", this, targetCall);
      return false;
    }

    referSubscriber.on("accepted", () => {
      // Both legs are about to be hung up below, but clear this explicitly
      // rather than relying on that - lwpCallControl's own cleanup (see its
      // "call.terminated" binding) checks isAttendedTransferPending() to
      // tell a completed transfer apart from a consultation call that died
      // before completing, and both hangups here race that same check.
      this._attendedTransferPending = false;

      this._emit("transfer.confirmed", this, targetCall);
      this.hangup();
      targetCall.hangup();
    });

    referSubscriber.on("failed", () => {
      this._emit("transfer.failed", this, targetCall);
    });

    referSubscriber.on("requestFailed", () => {
      this._emit("transfer.failed", this, targetCall);
    });

    this._emit("transfer.started", this, targetCall);

    return true;
  }

  /**
   * Downgrades a still-in-progress attended transfer to a blind one:
   * REFERs this call (the origin) directly to consultCall's target, the
   * same plain REFER transfer(target) always sends - no Replaces, and no
   * need for consultCall to have been answered first. Useful when whoever
   * was being consulted doesn't actually need to be spoken to. consultCall
   * is no longer needed either way (whether still ringing or already
   * answered) and is terminated as part of this.
   */
  transferToBlind(consultCall) {
    if (!this.hasSession() || !consultCall || !consultCall.hasSession()) {
      return false;
    }

    const target = consultCall.remoteIdentity(true).uri.toString();

    this.transfer(target);

    this._attendedTransferPending = false;
    consultCall._attendedTransferOrigin = null;
    consultCall.terminate();

    return true;
  }

  answer() {
    if (this.hasSession()) {
      if (this.getDirection() == "originating") {
        // JsSIP's answer() is for incoming sessions only - on an outgoing
        // one it throws NOT_SUPPORTED_ERROR. Before this guard that throw
        // landed in the catch below, where it was indistinguishable from a
        // media failure and so got the same treatment: reject(), which on
        // an outgoing session is a CANCEL. A stray answer - a headset going
        // off-hook while an outgoing call is ringing, a host app answering
        // whatever the primary call happens to be - therefore hung up a
        // perfectly good call mid-ring, and reported it as "User Denied
        // Media Access" (see _noUsableMedia below) when the microphone was
        // never the problem.
        //
        // Returning before startStreams() also avoids the orphaned media it
        // would otherwise leave behind: _createCallStream() clones the input
        // tracks before it dedupes on requestId, and an outgoing call
        // already holds an entry under this id, so the clone is never
        // registered in _startedStreams and never stopped - a live
        // microphone track leaked per stray answer().
        //
        // Emitted rather than silently swallowed. Nothing here is
        // recoverable - the caller asked for something that cannot happen -
        // but the bug is in whatever asked, and that is worth being able to
        // see from the host app.
        console.warn("[lwpCall] answer(): ignoring answer() on originating call " + this.getId() + "; only a terminating (inbound) call can be answered");
        this._emit("answer.ignored", this);

        return;
      }

      const mediaDevices = this._libwebphone.getMediaDevices();

      if (mediaDevices) {
        mediaDevices.startStreams(this.getId()).then((streams) => {
          // Re-checked rather than trusted from when answer() was called.
          // startStreams() bottoms out in getUserMedia(), which on the first
          // call of a page is a permission prompt of unbounded duration, and
          // the caller can give up while it sits open - JsSIP's answer()
          // throws InvalidStateError on a session that is no longer waiting
          // for one, and that throw lands inside this .then where only the
          // try/catch around the answer itself would ever see it.
          if (!this.isInProgress() || this.isEnded()) {
            this._emit("answer.abandoned", this);

            return;
          }

          const hasTracks = streams && streams.getTracks().length > 0;

          if (!hasTracks) {
            // Our own media pipeline, including its own recovery attempt in
            // _ensureMediaStream(), could not produce any usable media. Do
            // not answer with an empty stream - JsSIP would treat it as real
            // and silently connect with no audio in either direction. Do not
            // omit it and let JsSIP's own independent getUserMedia() take
            // over either - if that succeeded, the resulting stream would
            // live outside our own tracking (_startedStreams /
            // _mediaStreamPromise), silently breaking mute and device
            // switching for the rest of the call. Reject the call cleanly
            // instead - this sends a proper SIP rejection to the caller and
            // fires our normal "failed" event chain.
            // The SIP-level termination cause below will report as
            // "Rejected" (JsSIP hardcodes that for terminating a
            // not-yet-answered session), not the more specific
            // "User Denied Media Access" - _noUsableMedia flags this for the
            // "failed" binding below, which rewrites the cause on the event
            // we emit so listeners can tell this apart from a real decline.
            console.warn("[lwpCall] answer(): no usable media available (cause: User Denied Media Access) for call " + this.getId() + "; rejecting the call (SIP termination cause will report as: Rejected)");
            this._noUsableMedia = true;
            this._getSession().terminate({ status_code: 480, reason_phrase: "No Media Available" });
            return;
          }

          // Caught separately from the media failures below. A throw from
          // here is JsSIP refusing the answer itself - classically
          // InvalidStateError, when the caller gave up while the mic prompt
          // sat open - and the media pipeline did its job. Sharing the outer
          // catch meant sharing its _noUsableMedia flag, which rewrites the
          // cause on the "failed" event (see the session binding in
          // _initEventBindings) into "User Denied Media Access" - a
          // microphone diagnosis for something that was never about the
          // microphone, and a misleading one to be handed while debugging.
          //
          // The rejection itself is kept: whatever the reason we could not
          // answer, leaving the session un-answered until the INVITE times
          // out means the caller hears ringback throughout with no idea
          // anything went wrong.
          try {
            this._getSession().answer({ mediaStream: streams });
          } catch (error) {
            console.warn("[lwpCall] answer(): the session refused the answer for call " + this.getId() + " (not a media failure)", error);
            this._emit("error", this, error);

            // Guarded as below: the commonest way to get here is the caller
            // having already given up, and terminating a session that has
            // ended is not what "reject" means.
            if (this.isInProgress() && !this.isEnded()) {
              this.reject();
            }

            return;
          }

          this._emit("answered", this);
        }).catch((error) => {
          // Nothing was watching this promise before. A user clicking
          // "answer" at least sees their click do nothing; an auto-answered
          // call fails completely silently - no ringtone (it is suppressed
          // deliberately), no answer, no error - and the caller just hears
          // ringback until the INVITE times out. The window is widest
          // exactly where auto-answer lives: startStreams() bottoms out in
          // getUserMedia(), so on the first call of a page this is a
          // permission prompt of unbounded duration.
          //
          // Only media failures reach here now - startStreams() rejecting,
          // or one of the checks above throwing. JsSIP refusing the answer
          // is handled at the point it happens, above, so _noUsableMedia
          // below is only ever set for a call that genuinely could not get
          // media.
          console.warn("[lwpCall] answer() failed for call " + this.getId(), error);
          this._emit("error", this, error);

          // Rejected rather than left hanging. Without this the session sits
          // un-answered until the INVITE times out, and the caller hears
          // ringback the whole time with no idea anything went wrong - the
          // mic prompt was denied, dismissed, or never seen. A clean
          // rejection at least tells them, immediately.
          //
          // Guarded because the commonest way to get here is the caller
          // having already given up: terminating a session that has ended
          // is not what "reject" means, and would emit a "rejected" for a
          // call nobody rejected.
          if (this.isInProgress() && !this.isEnded()) {
            this._noUsableMedia = true;
            this.reject();
          }
        });
      } else {
        this._getSession().answer({});
        this._emit("answered", this);
      }
    }
  }

  reject() {
    if (this.hasSession()) {
      this._getSession().terminate();
      this._emit("rejected", this);
    }
  }

  /**
   * Answers a still-ringing inbound call with "302 Moved Temporarily" and a
   * Contact pointing at `target`, asking the PBX to route the call there
   * instead (e.g. a direct-to-voicemail feature code). Unlike reject(), the
   * intent is that the call moves elsewhere rather than ends - whether the
   * PBX honours a device's 302, and what it does with the user's other
   * ringing devices, is up to the PBX.
   *
   * `target` may be a full SIP URI or just a user part ("**1001"), which is
   * completed against the registered domain the same way transfer()'s REFER
   * target is (JsSIP UA.normalizeTarget). Returns whether the redirect was
   * sent; no-ops (false) on an originating, answered or session-less call,
   * since only a ringing inbound INVITE can be answered with a 3xx.
   */
  redirect(target) {
    if (!this.hasSession() || !target) {
      return false;
    }

    if (this.getDirection() != "terminating" || this.isEstablished() || this.isEnded()) {
      console.warn("[lwpCall] redirect(): ignoring redirect() on call " + this.getId() + "; only a ringing inbound call can be redirected");
      this._emit("redirect.ignored", this, target);
      return false;
    }

    const userAgent = this._libwebphone.getUserAgent();
    const agent = userAgent ? userAgent.getAgent() : null;
    const uri = agent ? agent.normalizeTarget(target) : null;

    if (!uri) {
      console.warn("[lwpCall] redirect(): could not resolve target '" + target + "' for call " + this.getId());
      this._emit("redirect.failed", this, target);
      return false;
    }

    // JsSIP reports every local termination of a not-yet-answered session
    // as "Rejected" - this flag lets the "failed" binding report the real
    // cause instead, the same way _noUsableMedia does.
    this._redirectedTo = uri.toString();
    this._getSession().terminate({
      status_code: 302,
      reason_phrase: "Moved Temporarily",
      extraHeaders: ["Contact: <" + this._redirectedTo + ">"],
    });
    this._emit("redirected", this, this._redirectedTo);

    return true;
  }

  renegotiate() {
    if (this.hasSession() && !this.isOnHold()) {
      this._getSession().renegotiate();
      this._updateStreams();
      this._emit("renegotiated", this);
    }
  }

  sendDTMF(signal, options) {
    if (this.hasSession()) {
      this._getSession().sendDTMF(signal, options);
      this._emit("send.dtmf", this, signal, options);
    }
  }

  changeVolume(volume = null, kind = null) {
    if (volume === null && this._libwebphone.getAudioContext()) {
      volume = this._libwebphone
        .getAudioContext()
        .getVolume("remote", { scale: false, relativeToMaster: true });
    }

    if (!volume && volume !== 0) {
      return;
    }

    if (volume < 0) {
      volume = 0;
    }

    if (volume > 1) {
      volume = 1;
    }

    if (kind) {
      const element = this._streams.remote.elements[kind];
      if (element) {
        element.volume = volume;
      }
    } else {
      Object.keys(this._streams.remote.elements).forEach((kind) => {
        const element = this._streams.remote.elements[kind];
        if (element) {
          element.volume = volume;
        }
      });
    }
  }

  replaceSenderTrack(newTrack, renegotiate = true) {
    const peerConnection = this.getPeerConnection();
    if (!peerConnection) {
      return;
    }

    if (
      peerConnection.signalingState == "closed" ||
      peerConnection.connectionState == "closed"
    ) {
      return;
    }

    const sender = this._findSender(peerConnection, newTrack.kind);

    if (sender) {
      // replaceTrack() keeps the sender's encoding parameters, so a paused
      // encoder (see _setAudioSenderActive()) stays paused.
      return sender.replaceTrack(newTrack).then(() => {
        if (renegotiate) {
          this.renegotiate();
        }
      });
    } else {
      peerConnection.addTrack(newTrack);
      if (newTrack.kind == "audio") {
        // A brand-new sender comes up active - re-apply the hold pause to it.
        this._syncAudioSenderActive();
      }
      if (renegotiate) {
        this.renegotiate();
      }
      return Promise.resolve();
    }
  }

  /**
   * Hands this call a hot-plugged input device's track. lwpMediaDevices
   * emits its shared master track, so the call takes its own clone - as it
   * does on answer (lwpMediaDevices._createCallStream()) - or toggling
   * track.enabled to mute this call would mute every call, and stopping
   * this call's tracks on hangup would kill the microphone for all of them.
   * The clone is enabled per this call's primary/mute state, and the
   * replaced track - this call's own clone - is stopped once swapped out so
   * the old device is released.
   */
  _replaceInputTrack(masterTrack) {
    const peerConnection = this.getPeerConnection();
    const sender = peerConnection
      ? this._findSender(peerConnection, masterTrack.kind)
      : null;
    const oldTrack = sender ? sender.track : null;
    const track = masterTrack.clone();

    // The same state _connectStreams()/_disconnectStreams(), the mute
    // handling and JsSIP's hold leave a sender track in: live only while
    // primary, unmuted and not held.
    track.enabled =
      this.isPrimary() &&
      !this.isMuted(true)[masterTrack.kind] &&
      !this.isOnHold();

    const replaced = this.replaceSenderTrack(track);

    if (!replaced) {
      track.stop();
      return;
    }

    replaced
      .then(() => {
        if (oldTrack && oldTrack !== masterTrack) {
          oldTrack.stop();
        }
      })
      .catch((error) => {
        if (!sender || sender.track !== track) {
          track.stop();
        }
        this._emit("error", this, error);
      });
  }

  /**
   * The sender for a track kind: the one carrying a track of that kind, or
   * failing that one emptied by _clearSenderTrack() whose transceiver still
   * sends - reusing it puts a replugged device back on the same m-line with
   * no renegotiation, where addTrack() would add a second m-line (a
   * transceiver that has already sent is never reused by addTrack()).
   */
  _findSender(peerConnection, kind) {
    const withTrack = peerConnection.getSenders().find((sender) => {
      return sender.track && sender.track.kind == kind;
    });

    if (withTrack || typeof peerConnection.getTransceivers != "function") {
      return withTrack || null;
    }

    const emptied = peerConnection.getTransceivers().find((transceiver) => {
      return (
        !transceiver.stopped &&
        !transceiver.sender.track &&
        transceiver.receiver &&
        transceiver.receiver.track &&
        transceiver.receiver.track.kind == kind &&
        (transceiver.direction == "sendrecv" ||
          transceiver.direction == "sendonly")
      );
    });

    return emptied ? emptied.sender : null;
  }

  /**
   * Stops sending a kind without renegotiating: the sender is emptied with
   * replaceTrack(null), so its transceiver (and m-line) stay as they are for
   * a replacement track to reuse - see _findSender(). Used when the input
   * device is lost; this call's own clone is stopped to release it.
   */
  _clearSenderTrack(kind) {
    const peerConnection = this.getPeerConnection();
    if (
      !peerConnection ||
      peerConnection.signalingState == "closed" ||
      peerConnection.connectionState == "closed"
    ) {
      return;
    }

    const sender = peerConnection.getSenders().find((sender) => {
      return sender.track && sender.track.kind == kind;
    });

    if (!sender) {
      return;
    }

    const oldTrack = sender.track;

    sender
      .replaceTrack(null)
      .then(() => {
        oldTrack.stop();
      })
      .catch((error) => {
        this._emit("error", this, error);
      });
  }

  removeSenderTrack(kind) {
    const peerConnection = this.getPeerConnection();
    if (!peerConnection) {
      return;
    }

    if (
      peerConnection.signalingState == "closed" ||
      peerConnection.connectionState == "closed"
    ) {
      return;
    }

    const senders = peerConnection.getSenders();
    const sender = senders.find((sender) => {
      const track = sender.track;
      if (track) {
        return track.kind == kind;
      }
    });

    if (sender) {
      peerConnection.removeTrack(sender);
      this.renegotiate();
    }
  }

  summary() {
    const direction = this.getDirection();
    const { audio: isAudioMuted, video: isVideoMuted } = this.isMuted(true);

    return {
      callId: this.getId(),
      hasSession: this.hasSession(),
      progress: this.isInProgress(),
      established: this.isEstablished(),
      ended: this.isEnded(),
      held: this.isOnHold(),
      isAudioMuted,
      isVideoMuted,
      primary: this.isPrimary(),
      inConference: this.isInConference(),
      conferenceId: this.getConferenceId(),
      inTransfer: this.isInTransfer(),
      direction: direction,
      terminating: direction == "terminating",
      originating: direction == "originating",
      alertInfo: this.getAlertInfo(),
      localIdentity: this.localIdentity(),
      remoteIdentity: this.remoteIdentity(),
      remoteIdentityOverride: this.remoteIdentityOverride(),
    };
  }

  /** Init functions */

  _initMediaElement(elementKind, deviceKind) {
    const element = document.createElement(elementKind);

    if (elementKind === "video") {
      try {
        element.setAttribute('webkit-playsinline', 'webkit-playsinline');
        element.setAttribute('playsinline', 'playsinline');
      } catch (error) {
        this._emit("error", this, error);
      }
    }

    if (this.hasSession() && element.setSinkId !== undefined) {
      const preferedDevice = this._libwebphone
        .getMediaDevices()
        .getPreferedDevice(deviceKind);

      if (preferedDevice) {
        // Both branches are needed: setSinkId throws synchronously where it
        // isn't implemented, and rejects asynchronously for a device it can't
        // use - a try/catch alone leaves the latter unhandled.
        try {
          element.setSinkId(preferedDevice.id).catch((error) => {
            this._emit("error", this, error);
          });
        } catch (error) {
          this._emit("error", this, error);
        }
      }
    }

    return element;
  }

  _initProperties() {
    this._primary = false;

    this._inTransfer = false;

    this._attendedTransferPending = false;

    this._conferenceActive = false;

    this._conferenceId = null;

    this._remoteIdentityOverride = null;

    this._muteHint = false;

    // Set right before we self-terminate a not-yet-answered session because
    // our own media pipeline couldn't produce a usable stream (see answer()).
    // JsSIP hardcodes the SIP-level failure cause to "Rejected" for that
    // termination - identical to a real user decline - so this flag is the
    // only way the "failed" binding below can tell them apart and report the
    // real cause instead.
    this._noUsableMedia = false;

    // The Contact URI this call was redirected to, if redirect() sent a 302 -
    // read by the "failed" binding the same way as _noUsableMedia above.
    this._redirectedTo = null;

    this._config = this._libwebphone._config.call;

    // Decided once, here, and read everywhere else - never re-derived.
    // Auto-answer needs two coordinated behaviours (answer the call, and
    // don't alert for it) at sites far apart in this file, and when each
    // evaluated _shouldAutoAnswer() independently they drifted: #31022
    // removed both, and its follow-up restored only the answering half,
    // leaving auto-answered calls ringing right up until they connected.
    // Must stay above the isRinging() check at the end of this method.
    this._autoAnswer = this._shouldAutoAnswer();

    this._streams = {
      remote: {
        mediaStream: new MediaStream(),
        kinds: {
          audio: false,
          video: false,
        },
        elements: {
          audio: this._initMediaElement("audio", "audiooutput"),
          // "audiooutput", not "videoinput": the only thing _initMediaElement
          // does with the device kind is setSinkId(), which wants an audio
          // output. Passing a camera id rejects with NotFoundError.
          video: this._initMediaElement("video", "audiooutput"),
        },
      },
      local: {
        mediaStream: new MediaStream(),
        kinds: {
          audio: false,
          video: false,
        },
        elements: {
          audio: this._initMediaElement("audio", "audiooutput"),
          // "audiooutput", not "videoinput": the only thing _initMediaElement
          // does with the device kind is setSinkId(), which wants an audio
          // output. Passing a camera id rejects with NotFoundError.
          video: this._initMediaElement("video", "audiooutput"),
        },
      },
    };

    // Kept so _destroyCall() can remove them again - see
    // _destroyElementEventBindings().
    this._elementEventBindings = [];

    Object.keys(this._streams).forEach((type) => {
      Object.keys(this._streams[type].elements).forEach((kind) => {
        const element = this._streams[type].elements[kind];

        lwpUtils.mediaElementEvents().forEach((eventName) => {
          const handler = (event) => {
            this._emit(
              type + "." + kind + "." + eventName,
              this,
              element,
              event
            );
          };
          this._elementEventBindings.push({ element, eventName, handler });
          element.addEventListener(eventName, handler);
        });

        if (this._config.useAudioContext) {
          element.muted = true;
        } else {
          // NOTE: don't mute the remote audio by default
          element.muted = !(type == "remote" && kind == "audio");
        }
        element.preload = "none";

        this._emit(type + "." + kind + ".element", this, element);
      });
    });

    if (this.isRinging()) {
      this._emit("ringing.started", this);
    }
  }

  _initEventBindings() {
    // Unbind anything a previous run registered rather than orphaning it by
    // overwriting the registries.
    this._destroyEventBindings();

    this._libwebphoneEventBindings = [];
    this._documentEventBindings = [];

    const bind = (event, handler) => {
      this._libwebphoneEventBindings.push({ event, handler });
      this._libwebphone.on(event, handler);
    };

    const bindDocument = (event, handler) => {
      this._documentEventBindings.push({ event, handler });
      document.addEventListener(event, handler);
    };

    bind(
      "mediaDevices.audio.input.changed",
      (lwp, mediaDevices, newTrack) => {
        // While in a conference the sender carries the mixed output, not a
        // direct mic track - lwpConference owns reconnecting the mic tap on
        // this same event, so replacing the sender here would fight it.
        if (this.hasSession() && !this.isInConference()) {
          if (newTrack) {
            this._replaceInputTrack(newTrack.track);
          } else {
            this.removeSenderTrack("audio");
          }
        }
      }
    );
    bind(
      "mediaDevices.video.input.changed",
      (lwp, mediaDevices, newTrack) => {
        if (this.hasSession() && newTrack) {
          this._replaceInputTrack(newTrack.track);
        }
      }
    );
    // The last device of a kind was unplugged and nothing replaced it: drop
    // the dead sender track rather than keep sending from a device that is
    // gone. Emptied rather than removed, so a replugged device goes back on
    // the same m-line (see _findSender()). As above, lwpConference owns the
    // sender while in a conference.
    bind("mediaDevices.audio.input.lost", () => {
      if (this.hasSession() && !this.isInConference()) {
        this._clearSenderTrack("audio");
      }
    });
    bind("mediaDevices.video.input.lost", () => {
      if (this.hasSession()) {
        this._clearSenderTrack("video");
      }
    });
    bind(
      "mediaDevices.audio.output.changed",
      (lwp, mediaDevices, preferedDevice) => {
        Object.keys(this._streams.remote.elements).forEach((kind) => {
          const element = this._streams.remote.elements[kind];
          if (element && element.setSinkId !== undefined) {
            // As in _initMediaElement(): catch both the synchronous throw and
            // the rejection.
            try {
              element.setSinkId(preferedDevice.id).catch((error) => {
                this._emit("error", this, error);
              });
            } catch (error) {
              this._emit("error", this, error);
            }
          }
        });
      }
    );

    bind("audioContext.channel.master.volume", () => {
      this.changeVolume();
    });
    bind("audioContext.channel.remote.volume", () => {
      this.changeVolume();
    });

    if (this.hasPeerConnection()) {
      const peerConnection = this.getPeerConnection();
      this._emit("peerconnection", this, peerConnection);
      this._bindPeerConnection(peerConnection, "track", (...event) => {
        this._emit("peerconnection.add.track", this, ...event);
        this._updateStreams();
      });
      this._bindPeerConnection(peerConnection, "removestream", (...event) => {
        this._emit("peerconnection.remove.track", this, ...event);
        this._updateStreams();
      });
    }
    if (this.hasSession()) {
      this._bindSession("progress", (...event) => {
        this._emit("progress", this, ...event);
      });
      this._bindSession("connecting", () => {
        // Mute video and audio after the local media stream is added into RTCSession
        //
        // Muted here rather than after answering, for the same reason
        // startWithAudioMuted is: this runs as the local stream is attached
        // to the session, so the microphone is closed before any RTP has
        // left. Muting once the call was established would leak however
        // long that took.
        const autoAnswerMuted =
          this._autoAnswer && (this._config.autoAnswer || {}).muteMicrophone;

        this._getSession().mute({
          audio: this._config.startWithAudioMuted || !!autoAnswerMuted,
          video: this._config.startWithVideoMuted,
        });
      });
      this._bindSession("confirmed", (...event) => {
        this._answerTime = new Date();
        this._emit("ringing.stopped", this);
        this._emit("established", this, ...event);
      });
      this._bindSession("newDTMF", (...event) => {
        this._emit("receive.dtmf", this, ...event);
      });
      this._bindSession("newInfo", (...event) => {
        this._emit("receive.info", this, ...event);
      });
      // Only a locally-initiated hold pauses our encoder: _syncAudioSenderActive()
      // reads JsSIP's local hold flag, so a remote hold/unhold leaves it as is.
      // When the far end holds us, our SDP answer goes recvonly/inactive and
      // the browser stops sending anyway.
      this._bindSession("hold", (event) => {
        this._emit("hold", this, event);
        this._syncAudioSenderActive();
      });
      this._bindSession("unhold", (event) => {
        this._emit("unhold", this, event);
        if (event.originator === "local") {
          this._updateStreams();
        }
        this._syncAudioSenderActive();
      });
      this._bindSession("update", (event) => {
        this._applyAssertedIdentity(event.request);
      });
      this._bindSession("muted", (...event) => {
        this._emit("muted", this, ...event);
      });
      this._bindSession("unmuted", (...event) => {
        this._emit("unmuted", this, ...event);
      });
      this._bindSession("ended", (...event) => {
        this._destroyCall();
        this._emit("ended", this, ...event);
      });
      this._bindSession("failed", (...event) => {
        this._destroyCall();
        if (this._noUsableMedia && event[0]) {
          // Rewrite the generic "Rejected" cause JsSIP always reports for
          // this termination into the specific reason a listener actually
          // needs, so it isn't indistinguishable from a real user decline.
          event[0] = { ...event[0], cause: "User Denied Media Access" };
        } else if (this._redirectedTo && event[0]) {
          // Same for redirect(): a 302 is not a decline.
          event[0] = { ...event[0], cause: "Redirected" };
        }
        this._emit("failed", this, ...event);
      });
      this._bindSession("peerconnection", (...data) => {
        const peerConnection = data[0].peerconnection;
        this._emit("peerconnection", this, peerConnection);
        this._bindPeerConnection(peerConnection, "track", (...event) => {
          this._emit("peerconnection.add.track", this, ...event);
          this._updateStreams();
        });
        this._bindPeerConnection(peerConnection, "remotestream", (...event) => {
          this._emit("peerconnection.remove.track", this, ...event);
          this._updateStreams();
        });
      });

      if (this._config.globalKeyShortcuts) {
        bindDocument("keydown", (event) => {
          if (
            event.target != document.body ||
            event.repeat ||
            !this.isPrimary()
          ) {
            return;
          }

          switch (event.key) {
            case " ":
              if (this._config.keys["spacebar"].enabled) {
                this._config.keys["spacebar"].action(event, this);
              }
              break;
          }
        });
        bindDocument("keyup", (event) => {
          if (
            event.target != document.body ||
            event.repeat ||
            !this.isPrimary()
          ) {
            return;
          }

          switch (event.key) {
            case " ":
              if (this._config.keys["spacebar"].enabled) {
                this._config.keys["spacebar"].action(event, this);
              }
              break;
          }
        });
      }
    }
  }

  /** Helper functions */

  /**
   * session.on(), recorded so _destroyEventBindings() can remove it again.
   * The session is stored with each binding because _destroyCall() runs
   * from inside the session's own "ended"/"failed" handlers and clears
   * _session straight afterwards.
   */
  _bindSession(event, handler) {
    const session = this._getSession();

    if (!session) {
      return;
    }

    if (!this._sessionEventBindings) {
      this._sessionEventBindings = [];
    }

    this._sessionEventBindings.push({ session, event, handler });
    session.on(event, handler);
  }

  /**
   * peerConnection.addEventListener(), recorded so _destroyEventBindings()
   * can remove it again.
   */
  _bindPeerConnection(peerConnection, event, handler) {
    if (!this._peerConnectionEventBindings) {
      this._peerConnectionEventBindings = [];
    }

    this._peerConnectionEventBindings.push({ peerConnection, event, handler });
    peerConnection.addEventListener(event, handler);
  }

  /**
   * Picks the caller identity out of the P-Asserted-Identity header(s) of an
   * in-dialog UPDATE (sent e.g. on retrieving a call from park) and, if it
   * differs from the current one, stores it as remoteIdentityOverride() and
   * emits "remoteIdentity.updated".
   *
   * Every value is considered, in order - RFC 3325 allows one SIP and one
   * tel URI, in separate headers or comma-separated in one - and the first
   * that parses wins. An UPDATE with no usable value (a session refresh, for
   * one) leaves any earlier override in place rather than clearing it.
   */
  _applyAssertedIdentity(request) {
    if (!request || typeof request.getHeaders != "function") {
      return;
    }

    const values = [];
    request.getHeaders("P-Asserted-Identity").forEach((header) => {
      values.push(...splitHeaderValues(header));
    });

    let identity = null;
    for (let i = 0; i < values.length && !identity; i++) {
      identity = parseAssertedIdentity(values[i]);
    }

    if (!identity) {
      return;
    }

    const current = this._remoteIdentityOverride;
    if (
      current &&
      current.uri_user == identity.uri_user &&
      current.display_name == identity.display_name
    ) {
      return;
    }

    this._remoteIdentityOverride = identity;
    this._emit("remoteIdentity.updated", this);

    // Splits a header value on the commas between entries, ignoring commas
    // inside a quoted display name or a <...> URI.
    function splitHeaderValues(header) {
      const parts = [];
      let current = "";
      let quoted = false;
      let bracketed = false;

      for (let i = 0; i < header.length; i++) {
        const c = header[i];

        if (quoted && c == "\\" && i + 1 < header.length) {
          current += c + header[++i];
          continue;
        }

        if (c == '"' && !bracketed) {
          quoted = !quoted;
        } else if (!quoted && c == "<") {
          bracketed = true;
        } else if (!quoted && c == ">") {
          bracketed = false;
        } else if (!quoted && !bracketed && c == ",") {
          parts.push(current);
          current = "";
          continue;
        }

        current += c;
      }

      parts.push(current);

      return parts.map((part) => part.trim()).filter((part) => part);
    }

    // name-addr or addr-spec, with a sip:, sips: or tel: URI.
    function parseAssertedIdentity(value) {
      const nameAddr = value.indexOf("<") == -1 ? "<" + value + ">" : value;

      // JsSIP's grammar only knows SIP URIs.
      const tel = nameAddr.match(
        /^\s*(?:"((?:[^"\\]|\\.)*)"|([^<]*?))\s*<\s*tel:([^;>\s]+)[^>]*>/i
      );
      if (tel) {
        const display_name = (
          tel[1] !== undefined ? tel[1].replace(/\\(.)/g, "$1") : tel[2]
        ).trim();

        return { display_name: display_name || null, uri_user: tel[3] };
      }

      const parsed = JsSIP.NameAddrHeader.parse(nameAddr);
      if (!parsed || !parsed.uri || !parsed.uri.user) {
        return null;
      }

      return {
        display_name: parsed.display_name || null,
        uri_user: parsed.uri.user,
      };
    }
  }

  _timeUpdate() {
    if (this._answerTime) {
      const duration = new Date() - this._answerTime;
      const options = {
        secondsDecimalDigits: 0,
      };

      this._emit(
        "timeupdate",
        this,
        this._answerTime,
        duration,
        prettyMilliseconds(Math.ceil(duration / 1000) * 1000, options)
      );
    }

    if (this.hasSession()) {
      setTimeout(() => {
        this._timeUpdate();
      }, 100);
    }
  }

  _destroyCall() {
    this._emit("terminated", this);

    if (this.isPrimary()) {
      this._clearPrimary(false);
    }

    this._destroyStreams();

    this._destroyEventBindings();

    this._destroyElementEventBindings();

    this._session = null;

    // Describes the session that just ended - don't let it outlive it.
    this._remoteIdentityOverride = null;

    // Cleared after "terminated" so listeners can still see a pending
    // attended transfer whose origin just died (lwpCallControl does).
    this._attendedTransferPending = false;
  }

  _destroyEventBindings() {
    (this._libwebphoneEventBindings || []).forEach(({ event, handler }) => {
      this._libwebphone.off(event, handler);
    });
    this._libwebphoneEventBindings = [];

    (this._documentEventBindings || []).forEach(({ event, handler }) => {
      document.removeEventListener(event, handler);
    });
    this._documentEventBindings = [];

    (this._sessionEventBindings || []).forEach(({ session, event, handler }) => {
      session.removeListener(event, handler);
    });
    this._sessionEventBindings = [];

    (this._peerConnectionEventBindings || []).forEach(
      ({ peerConnection, event, handler }) => {
        peerConnection.removeEventListener(event, handler);
      }
    );
    this._peerConnectionEventBindings = [];
  }

  // Separate from _destroyEventBindings(): these are registered by
  // _initProperties(), before _initEventBindings() runs (and unbinds).
  _destroyElementEventBindings() {
    (this._elementEventBindings || []).forEach(
      ({ element, eventName, handler }) => {
        element.removeEventListener(eventName, handler);
      }
    );
    this._elementEventBindings = [];
  }

  _getSession() {
    return this._session;
  }

  _setPrimary(resume = true, connectStreams = true) {
    if (this.isPrimary()) {
      return;
    }

    if (resume && this.isEstablished() && this.isOnHold()) {
      this.unhold();
    }

    this._emit("promoted", this);

    this._primary = true;

    if (connectStreams) {
      this._connectStreams();
    }
  }

  _clearPrimary(pause = true, disconnectStreams = true) {
    if (!this.isPrimary()) {
      return;
    }

    if (pause && this.isInConference()) {
      // Ordinary call-list traffic (a new call arriving, switching calls)
      // must not hold/disconnect a leg that's live in a conference. The
      // call's own session-ended cleanup path passes pause=false and is
      // unaffected by this guard - as does lwpConference.switchLeg(),
      // which also passes pause=false since it deliberately re-uses this
      // method purely for its flag-flip + promoted/demoted events.
      return;
    }

    if (this.isInTransfer()) {
      this._inTransfer = false;

      this._emit("transfer.failed", this);
    }

    this._primary = false;

    if (pause && this.isEstablished() && !this.isOnHold()) {
      this.hold();
    }

    if (disconnectStreams) {
      this._disconnectStreams();
    }

    this._emit("demoted", this);
  }

  _updateStreams() {
    Object.keys(this._streams).forEach((type) => {
      const peerConnection = this.getPeerConnection();
      const mediaStream = this._streams[type].mediaStream;
      if (peerConnection) {
        const peerTracks = [];
        switch (type) {
          case "remote":
            peerConnection.getReceivers().forEach((peer) => {
              if (peer.track) {
                peerTracks.push(peer.track);
              }
            });
            break;
          case "local":
            peerConnection.getSenders().forEach((peer) => {
              const track = peer.track;
              if (track) {
                // In conference mode this sender carries the shared mix
                // output; mute is enforced upstream on the mic gain node,
                // not by toggling this track (which would silence everyone).
                if (!this.isInConference()) {
                  track.enabled = !this.isMuted(true)[track.kind];
                }
                peerTracks.push(track);
              }
            });
            break;
        }
        this._syncTracks(mediaStream, peerTracks, type);
      }

      Object.keys(this._streams[type].elements).forEach((kind) => {
        const element = this._streams[type].elements[kind];
        if (element) {
          const track = mediaStream.getTracks().find((track) => {
            return track.kind == kind;
          });

          if (track) {
            this._streams[type].kinds[kind] = true;
            if (!element.srcObject || element.srcObject.id != mediaStream.id) {
              // A declickPause() still winding down from an earlier
              // disconnect must not pause the stream we're attaching.
              lwpUtils.cancelDeclickPause(element);
              element.srcObject = mediaStream;
            }
          } else {
            this._streams[type].kinds[kind] = false;
            element.srcObject = null;
          }
        }
      });
    });
  }

  _syncTracks(mediaStream, peerTracks, type) {
    const peerIds = peerTracks.map((track) => {
      return track.id;
    });
    const currentIds = mediaStream.getTracks().map((track) => {
      return track.id;
    });
    const addIds = peerIds.filter((peerId) => {
      return !currentIds.includes(peerId);
    });
    const removeIds = currentIds.filter((currentId) => {
      return !peerIds.includes(currentId);
    });
    mediaStream.getTracks().forEach((track) => {
      if (removeIds.includes(track.id)) {
        mediaStream.removeTrack(track);
        this._emit(
          type + "." + track.kind + ".removed",
          this,
          lwpUtils.trackParameters(mediaStream, track)
        );
      }
    });
    peerTracks.forEach((track) => {
      if (addIds.includes(track.id)) {
        mediaStream.addTrack(track);
        this._emit(
          type + "." + track.kind + ".added",
          this,
          lwpUtils.trackParameters(mediaStream, track)
        );
      }
    });
  }

  _connectStreams() {
    Object.keys(this._streams).forEach((type) => {
      const mediaStream = this._streams[type].mediaStream;
      this._emit(type + ".mediaStream.connect", this, mediaStream);
    });

    if (!this.hasSession()) {
      return;
    }

    const peerConnection = this.getPeerConnection();
    if (peerConnection && !this.isInConference()) {
      peerConnection.getSenders().forEach((peer) => {
        if (peer.track) {
          peer.track.enabled = true;
        }
      });
    }

    Object.keys(this._streams).forEach((type) => {
      Object.keys(this._streams[type].elements).forEach((kind) => {
        const element = this._streams[type].elements[kind];
        if (element) {
          // Outside the paused check, not inside it: mid-declick the element
          // is still *playing* (muted, pause pending), so a demote->promote
          // landing in that window would take neither branch and the pending
          // pause would then silence audio that should be running.
          lwpUtils.cancelDeclickPause(element);
        }

        if (element && element.paused) {
          element.play().catch(() => {
            /*
             * We are catching any play interuptions
             * because we get a "placeholder" remote video
             * track in the mediaStream for ALL calls but
             * it never gets data so the play never starts
             * and if we then pause there is a nasty looking
             * but ignorable error...
             *
             * https://developers.google.com/web/updates/2017/06/play-request-was-interrupted
             *
             */
          });
        }
        this._emit(type + "." + kind + ".connect", this, element);
      });
    });
  }

  _disconnectStreams() {
    Object.keys(this._streams).forEach((type) => {
      const mediaStream = this._streams[type].mediaStream;
      this._emit(type + ".mediaStream.disconnect", this, mediaStream);
    });

    if (!this.hasSession()) {
      return;
    }

    const peerConnection = this.getPeerConnection();
    if (peerConnection && !this.isInConference()) {
      peerConnection.getSenders().forEach((peer) => {
        if (peer.track) {
          peer.track.enabled = false;
        }
      });
    }

    Object.keys(this._streams).forEach((type) => {
      Object.keys(this._streams[type].elements).forEach((kind) => {
        const element = this._streams[type].elements[kind];
        if (element && !element.paused) {
          if (kind == "audio" && !element.muted) {
            // Only unmuted audio is actually producing sound, so only it can
            // click when cut mid-waveform. Video and muted elements pause
            // immediately, as before.
            lwpUtils.declickPause(element);
          } else {
            element.pause();
          }
        }
        this._emit(type + "." + kind + ".disconnect", this, element);
      });
    });
  }

  _destroyStreams() {
    this._emit("ringing.stopped", this);

    const peerConnection = this.getPeerConnection();
    if (peerConnection) {
      peerConnection.getSenders().forEach((peer) => {
        if (peer.track) {
          peer.track.stop();
        }
      });
    }
  }
}
