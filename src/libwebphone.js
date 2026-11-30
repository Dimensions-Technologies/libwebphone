"use strict";

import i18next from "i18next";
import EventEmitter from "eventemitter2";

import lwpUtils from "./lwpUtils";
import lwpUserAgent from "./lwpUserAgent";
import lwpBLF from "./lwpBLF";
import lwpCallList from "./lwpCallList";
import lwpConference from "./lwpConference";
import lwpCallControl from "./lwpCallControl";
import lwpDialpad from "./lwpDialpad";
import lwpMediaDevices from "./lwpMediaDevices";
import lwpVideoCanvas from "./lwpVideoCanvas";
import lwpAudioContext from "./lwpAudioContext";

export default class extends EventEmitter {
    constructor(config = {}) {
        // Every lwpCall binds its own listeners here, so eventemitter2's
        // default limit of 10 would warn once enough calls are up at once.
        super({ maxListeners: 0 });
        this._libwebphone = this;
        this._initProperties(config);
        this._initInternationalization(this._config.i18n);

        if (this._config.userAgent.enabled) {
            this._userAgent = new lwpUserAgent(this, this._config.userAgent);
        }

        if (this._config.blf.enabled) {
            this._blf = new lwpBLF(this, this._config.blf);
        }

        if (this._config.callList.enabled) {
            this._callList = new lwpCallList(this, this._config.callList);
        }

        if (this._config.mediaDevices.enabled) {
            this._mediaDevices = new lwpMediaDevices(this, this._config.mediaDevices);
        }

        if (this._config.audioContext.enabled) {
            this._audioContext = new lwpAudioContext(this, this._config.audioContext);
        }

        if (this._config.conference.enabled) {
            this._conference = new lwpConference(this, this._config.conference);
        }

        if (this._config.callControl.enabled) {
            this._callControl = new lwpCallControl(this, this._config.callControl);
        }

        if (this._config.dialpad.enabled) {
            this._dialpad = new lwpDialpad(this, this._config.dialpad);
        }

        if (this._config.videoCanvas.enabled) {
            this._videoCanvas = new lwpVideoCanvas(this, this._config.videoCanvas);
        }

        this._libwebphone._emit("created", this._libwebphone);
    } //end of constructor

    getBLF() {
        return this._blf;
    }

    getCallControl() {
        return this._callControl;
    }

    getCallList() {
        return this._callList;
    }

    getConference() {
        return this._conference;
    }

    getDialpad() {
        return this._dialpad;
    }

    getUserAgent() {
        return this._userAgent;
    }

    getMediaDevices() {
        return this._mediaDevices;
    }

    getVideoCanvas() {
        return this._videoCanvas;
    }

    getAudioContext() {
        return this._audioContext;
    }

    isAutoAnswerEnabled() {
        return !!this._autoAnswerConfig().enabled;
    }

    setAutoAnswerEnabled(enabled) {
        enabled = !!enabled;

        if (enabled == this.isAutoAnswerEnabled()) {
            return;
        }

        this._autoAnswerConfig().enabled = enabled;

        this._emit("autoAnswer.enabled", this, enabled);
    }

    toggleAutoAnswer() {
        this.setAutoAnswerEnabled(!this.isAutoAnswerEnabled());
    }

    isAutoAnswerMuteMicrophone() {
        return !!this._autoAnswerConfig().muteMicrophone;
    }

    setAutoAnswerMuteMicrophone(muted) {
        muted = !!muted;

        if (muted == this.isAutoAnswerMuteMicrophone()) {
            return;
        }

        this._autoAnswerConfig().muteMicrophone = muted;

        this._emit("autoAnswer.muteMicrophone", this, muted);
    }

    toggleAutoAnswerMuteMicrophone() {
        this.setAutoAnswerMuteMicrophone(!this.isAutoAnswerMuteMicrophone());
    }

    isAutoAnswerOnlyWhenIdle() {
        return !!this._autoAnswerConfig().onlyWhenIdle;
    }

    setAutoAnswerOnlyWhenIdle(onlyWhenIdle) {
        onlyWhenIdle = !!onlyWhenIdle;

        if (onlyWhenIdle == this.isAutoAnswerOnlyWhenIdle()) {
            return;
        }

        this._autoAnswerConfig().onlyWhenIdle = onlyWhenIdle;

        this._emit("autoAnswer.onlyWhenIdle", this, onlyWhenIdle);
    }

    toggleAutoAnswerOnlyWhenIdle() {
        this.setAutoAnswerOnlyWhenIdle(!this.isAutoAnswerOnlyWhenIdle());
    }

    _autoAnswerConfig() {
        const autoAnswer = this._config.call.autoAnswer;

        if (!autoAnswer || typeof autoAnswer != "object") {
            this._config.call.autoAnswer = {
                enabled: false,
                muteMicrophone: false,
            };

            return this._config.call.autoAnswer;
        }

        return autoAnswer;
    }

    getUtils() {
        return lwpUtils;
    }

    geti18n() {
        return i18next;
    }

    i18nAddResourceBundles(className, resources) {
        for (const lang in resources) {
            this.i18nAddResourceBundle(className, lang, resources[lang]);
        }
    }

    i18nAddResourceBundle(className, language, resource) {
        const bundle = {};
        bundle[className] = resource;
        i18next.addResourceBundle(language, "libwebphone", bundle, true);
        this._libwebphone._emit(
            "language.bundle.added",
            this._libwebphone,
            language,
            bundle
        );
    }

    i18nTranslator() {
        return this._translator;
    }

    /** Init functions */

    _initProperties(config) {
        var defaults = {
            i18n: { fallbackLng: "en" },
            dialpad: { enabled: true },
            blf: { enabled: true, keys: [] },
            callList: { enabled: true },
            conference: { enabled: true },
            callControl: { enabled: true },
            mediaDevices: { enabled: true },
            mediaPreviews: { enabled: false },
            audioContext: { enabled: true },
            userAgent: { enabled: true },
            videoCanvas: { enabled: true },
            call: {
                useAudioContext: false,
                globalKeyShortcuts: true,
                startWithAudioMuted: false,
                startWithVideoMuted: false,
                autoAnswer: {
                    enabled: true,
                    muteMicrophone: false,
                    // Whether an auto-answer header is ignored while another
                    // call is already established, the way most desk phones
                    // treat answer-after=0 when you are mid-conversation.
                    // The call is then presented completely normally - it
                    // rings, or gets the call waiting tone, and the user
                    // decides.
                    //
                    // Defaults to off to preserve existing behaviour, where
                    // the page is answered on top and the call you were on
                    // is put on hold.
                    onlyWhenIdle: false,
                },
                keys: {
                    spacebar: {
                        enabled: true,
                        action: (event, call) => {
                            if (event.type == "keydown") {
                                call._muteHint = call.isMuted();
                                if (call._muteHint) {
                                    call.unmute();
                                } else {
                                    call.mute();
                                }
                            } else {
                                if (call._muteHint) {
                                    call.mute();
                                } else {
                                    call.unmute();
                                }
                            }
                        },
                    },
                },
            },
        };
        this._config = lwpUtils.merge(defaults, config);
        this._config.call.useAudioContext =
            this._config.call.useAudioContext && this._config.audioContext.enabled;
    }

    _initInternationalization(config) {
        this._i18nPromise = i18next.init(config).then((translator) => {
            this._translator = translator;
            this._libwebphone._emit(
                "language.changed",
                this._libwebphone,
                translator
            );
        });
    }

    /** Helper functions */

    _blfEvent(type, blf, ...data) {
        data.unshift(blf);
        data.unshift(this._libwebphone);
        data.unshift("blf." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _callListEvent(type, callList, ...data) {
        data.unshift(callList);
        data.unshift(this._libwebphone);
        data.unshift("callList." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _conferenceEvent(type, conference, ...data) {
        data.unshift(conference);
        data.unshift(this._libwebphone);
        data.unshift("conference." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _callControlEvent(type, callControl, ...data) {
        data.unshift(callControl);
        data.unshift(this._libwebphone);
        data.unshift("callControl." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }
    _dialpadEvent(type, dialpad, ...data) {
        data.unshift(dialpad);
        data.unshift(this._libwebphone);
        data.unshift("dialpad." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _userAgentEvent(type, userAgent, ...data) {
        data.unshift(userAgent);
        data.unshift(this._libwebphone);
        data.unshift("userAgent." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _mediaDevicesEvent(type, mediaDevices, ...data) {
        data.unshift(mediaDevices);
        data.unshift(this._libwebphone);
        data.unshift("mediaDevices." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _audioContextEvent(type, audioContext, ...data) {
        data.unshift(audioContext);
        data.unshift(this._libwebphone);
        data.unshift("audioContext." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _callEvent(type, call, ...data) {
        data.unshift(call);
        data.unshift(this._libwebphone);
        data.unshift("call." + type);

        this._libwebphone._emit.apply(this._libwebphone, data);

        if (call.isPrimary()) {
            data.shift();
            data.unshift("call.primary." + type);
            this._libwebphone._emit.apply(this._libwebphone, data);

            data.shift();
            data.unshift("call.primary.update");
            data.push(type);
            this._libwebphone._emit.apply(this._libwebphone, data);
        }
    }

    _videoCanvasEvent(type, video, ...data) {
        data.unshift(video);
        data.unshift(this._libwebphone);
        data.unshift("videoCanvas." + type);
        this._libwebphone._emit.apply(this._libwebphone, data);
    }

    _emit(...args) {
        this.emit(...args);
    }
} //End of default class
