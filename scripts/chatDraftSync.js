const SAVE_DELAY_MS = 500;

function getChatScope({ getCurrentChatId, groupId, characters, characterId }) {
    const chatId = getCurrentChatId();
    if (chatId == null || chatId === '') return null;

    if (groupId) return JSON.stringify(['group', String(groupId), String(chatId)]);

    const avatar = characters[characterId]?.avatar;
    return avatar ? JSON.stringify(['character', avatar, String(chatId)]) : null;
}

function encodeDraft(scope, text) {
    const bytes = new TextEncoder().encode(JSON.stringify({ scope, text }));
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(binary);
}

export function initChatDraftSync({ getContext, getStringHash, isEnabled }) {
    const drafts = new Map();
    let ready = false;
    let enabled = false;
    let activeDraft = null;
    let neutralText = '';
    let applyingDraft = false;
    let warned = false;

    const getTextarea = () => document.getElementById('send_textarea');

    function reportFailure() {
        if (warned) return;
        warned = true;
        globalThis.toastr?.warning('The server could not sync the chat draft.', 'Guided Generations');
    }

    function showText(textarea, text) {
        if (textarea.value === text) return;
        applyingDraft = true;
        try {
            textarea.value = text;
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
        } finally {
            applyingDraft = false;
        }
    }

    async function save(draft) {
        clearTimeout(draft.timer);
        draft.timer = null;
        if (!enabled || draft.saving || draft.version === draft.savedVersion) return;

        draft.saving = true;
        const version = draft.version;
        try {
            const body = JSON.stringify({ name: draft.file, data: encodeDraft(draft.scope, draft.text) });
            const response = await fetch('/api/files/upload', {
                method: 'POST',
                headers: getContext().getRequestHeaders(),
                body,
                // Small drafts can finish uploading when the page is closed or refreshed.
                keepalive: body.length < 60_000,
            });
            if (!response.ok) throw new Error('Draft upload failed');
            draft.savedVersion = version;
            warned = false;
        } catch {
            reportFailure();
        } finally {
            draft.saving = false;
            if (draft.version !== version && !draft.timer) void save(draft);
        }
    }

    async function restore(draft, textarea) {
        if (draft.saving || draft.version !== draft.savedVersion) return;
        const version = draft.version;
        const displayedText = textarea.value;
        const request = ++draft.readRequest;
        try {
            const response = await fetch(`/user/files/${draft.file}`, { cache: 'no-store' });
            let text = draft.initialText;
            if (response.status !== 404) {
                if (!response.ok) throw new Error('Draft download failed');
                const stored = await response.json();
                if (stored?.scope !== draft.scope || typeof stored.text !== 'string') {
                    throw new Error('Invalid chat draft');
                }
                text = stored.text;
            }
            if (!enabled || activeDraft !== draft || request !== draft.readRequest ||
                version !== draft.version || textarea.value !== displayedText ||
                getChatScope(getContext()) !== draft.scope) return;

            if (response.status !== 404) draft.initialText = '';
            draft.text = text;
            showText(textarea, text);
            warned = false;
        } catch {
            if (enabled && activeDraft === draft && request === draft.readRequest) reportFailure();
        }
    }

    function switchChat(preserveCurrentInput = false) {
        if (!enabled) return;
        const textarea = getTextarea();
        if (!textarea) return;

        const scope = getChatScope(getContext());
        if (scope === activeDraft?.scope) {
            void restore(activeDraft, textarea);
            return;
        }

        if (activeDraft) void save(activeDraft);
        else neutralText = textarea.value;

        activeDraft = null;
        if (!scope) {
            showText(textarea, neutralText);
            return;
        }

        if (!drafts.has(scope)) {
            const initialText = preserveCurrentInput ? textarea.value : '';
            drafts.set(scope, {
                scope,
                file: `gg-draft-${getStringHash(scope).toString(36)}-${getStringHash(scope, 1).toString(36)}.json`,
                initialText,
                text: initialText,
                version: 0,
                savedVersion: 0,
                readRequest: 0,
            });
        }
        activeDraft = drafts.get(scope);
        showText(textarea, activeDraft.text);
        void restore(activeDraft, textarea);
    }

    function updateSetting() {
        if (!ready || enabled === isEnabled()) return;
        enabled = isEnabled();
        if (enabled) {
            switchChat(true);
        } else {
            for (const draft of drafts.values()) clearTimeout(draft.timer);
            drafts.clear();
            activeDraft = null;
        }
    }

    function flushDrafts() {
        if (!enabled) return;
        for (const draft of drafts.values()) void save(draft);
    }

    document.addEventListener('input', event => {
        const draft = activeDraft;
        if (!enabled || applyingDraft || !draft || event.target !== getTextarea()) return;
        if (getChatScope(getContext()) !== draft.scope || draft.text === event.target.value) return;

        draft.initialText = '';
        draft.text = event.target.value;
        draft.version++;
        clearTimeout(draft.timer);
        draft.timer = setTimeout(() => void save(draft), SAVE_DELAY_MS);
    });

    const { eventSource, eventTypes } = getContext();
    eventSource.on(eventTypes.APP_READY, () => {
        ready = true;
        updateSetting();
    });
    eventSource.on(eventTypes.CHAT_CHANGED, () => switchChat());
    window.addEventListener('online', flushDrafts);
    window.addEventListener('pagehide', flushDrafts);
    document.addEventListener('visibilitychange', () => {
        flushDrafts();
        if (!document.hidden && activeDraft) switchChat();
    });

    return updateSetting;
}
