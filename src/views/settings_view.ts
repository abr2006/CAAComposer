import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { get_workspace_root } from '../config/caa_config';
import {
    build_setting_item_state,
    CAA_SETTING_DEFINITIONS,
    CaaSettingItemState,
    CaaSettingScope,
    find_setting_definition,
    normalize_setting_value,
    resolve_user_settings_json_path,
} from '../config/caa_settings_model';
import { t } from '../i18n/t';
import { get_settings_webview_strings } from '../i18n/webview_strings';
import { remap_unc_path_to_local_symlink } from '../tools/buildlink_service';
import { get_webview_nonce, pick_folder_dialog, wrap_webview_html } from './webview_utils';

const SETTINGS_VIEW_TYPE = 'caaComposer.settings';
const CONFIG_SECTION = 'caaComposer';

interface SettingsPanelSnapshot {
    scope: CaaSettingScope;
    has_workspace: boolean;
    workspace_root: string;
    items: CaaSettingItemState[];
    force_sync: boolean;
}

type SettingsWebviewMessage =
    | { type: 'ready' }
    | { type: 'setScope'; payload?: { scope?: string } }
    | { type: 'updateSetting'; payload?: { key?: string; value?: unknown } }
    | { type: 'resetSetting'; payload?: { key?: string } }
    | { type: 'pickPath'; payload?: { key?: string } }
    | { type: 'openSettingsJson' };

/**
 * CAA Composer 独立设置面板（避免扩展宿主调用 workbench.action.openSettings 触发 Cursor RPC 卡顿）
 */
export class CaaSettingsPanel {
    private static current_panel_?: CaaSettingsPanel;

    private readonly panel_: vscode.WebviewPanel;
    private readonly context_: vscode.ExtensionContext;
    private readonly disposables_: vscode.Disposable[] = [];
    private scope_: CaaSettingScope = 'user';

    private constructor(panel: vscode.WebviewPanel, context: vscode.ExtensionContext) {
        this.panel_ = panel;
        this.context_ = context;
        this.panel_.webview.html = this.get_html_(this.panel_.webview);

        this.disposables_.push(
            this.panel_.webview.onDidReceiveMessage((message: SettingsWebviewMessage) => {
                void this.handle_message_(message);
            }),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration(CONFIG_SECTION)) {
                    this.post_snapshot_(false);
                }
            }),
            vscode.workspace.onDidChangeWorkspaceFolders(() => {
                if (this.scope_ === 'workspace' && !get_workspace_root()) {
                    this.scope_ = 'user';
                }
                this.post_snapshot_(true);
            }),
            this.panel_.onDidDispose(() => {
                this.dispose_();
            })
        );
    }

    /**
     * 打开或聚焦 CAA Composer 设置面板
     */
    static open(context: vscode.ExtensionContext): void {
        if (CaaSettingsPanel.current_panel_) {
            CaaSettingsPanel.current_panel_.panel_.reveal(vscode.ViewColumn.Active);
            CaaSettingsPanel.current_panel_.post_snapshot_(false);
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            SETTINGS_VIEW_TYPE,
            t('CAA Composer Settings'),
            vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
            }
        );

        CaaSettingsPanel.current_panel_ = new CaaSettingsPanel(panel, context);
    }

    private dispose_(): void {
        if (CaaSettingsPanel.current_panel_ === this) {
            CaaSettingsPanel.current_panel_ = undefined;
        }
        while (this.disposables_.length > 0) {
            const disposable = this.disposables_.pop();
            disposable?.dispose();
        }
    }

    private get_target_(): vscode.ConfigurationTarget {
        return this.scope_ === 'workspace'
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
    }

    private build_snapshot_(force_sync: boolean): SettingsPanelSnapshot {
        const workspace_root = get_workspace_root() ?? '';
        const has_workspace = workspace_root.length > 0;
        if (this.scope_ === 'workspace' && !has_workspace) {
            this.scope_ = 'user';
        }

        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const items = CAA_SETTING_DEFINITIONS.map((def) => {
            const inspected = config.inspect(def.key);
            return build_setting_item_state(def, this.scope_, inspected);
        });

        return {
            scope: this.scope_,
            has_workspace,
            workspace_root,
            items,
            force_sync,
        };
    }

    private post_snapshot_(force_sync: boolean): void {
        void this.panel_.webview.postMessage({
            type: 'state',
            payload: this.build_snapshot_(force_sync),
        });
    }

    private async handle_message_(message: SettingsWebviewMessage): Promise<void> {
        switch (message.type) {
            case 'ready':
                this.post_snapshot_(true);
                break;
            case 'setScope': {
                const requested = message.payload?.scope;
                if (requested === 'workspace' && !get_workspace_root()) {
                    this.post_snapshot_(false);
                    break;
                }
                if (requested === 'user' || requested === 'workspace') {
                    this.scope_ = requested;
                    this.post_snapshot_(true);
                }
                break;
            }
            case 'updateSetting': {
                const key = message.payload?.key;
                if (typeof key === 'string') {
                    await this.update_setting_(key, message.payload?.value, false);
                }
                break;
            }
            case 'resetSetting': {
                const key = message.payload?.key;
                if (typeof key === 'string') {
                    await this.reset_setting_(key);
                }
                break;
            }
            case 'pickPath': {
                const key = message.payload?.key;
                if (typeof key === 'string') {
                    await this.pick_path_for_setting_(key);
                }
                break;
            }
            case 'openSettingsJson':
                await this.open_settings_json_();
                break;
        }
    }

    private async update_setting_(
        key: string,
        raw_value: unknown,
        force_sync: boolean
    ): Promise<void> {
        const def = find_setting_definition(key);
        if (!def) {
            return;
        }

        if (this.scope_ === 'workspace' && !get_workspace_root()) {
            vscode.window.showWarningMessage(t('Open a folder first to edit Workspace settings.'));
            this.post_snapshot_(true);
            return;
        }

        const normalized = normalize_setting_value(def, raw_value);
        try {
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            await config.update(def.key, normalized, this.get_target_());
            this.post_snapshot_(force_sync);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(t('Failed to update setting: {0}', message));
            this.post_snapshot_(true);
        }
    }

    private async reset_setting_(key: string): Promise<void> {
        const def = find_setting_definition(key);
        if (!def) {
            return;
        }

        if (this.scope_ === 'workspace' && !get_workspace_root()) {
            this.post_snapshot_(true);
            return;
        }

        try {
            const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
            await config.update(def.key, undefined, this.get_target_());
            this.post_snapshot_(true);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(t('Failed to update setting: {0}', message));
            this.post_snapshot_(true);
        }
    }

    private async pick_path_for_setting_(key: string): Promise<void> {
        const def = find_setting_definition(key);
        if (!def || (def.type !== 'path' && def.type !== 'paths')) {
            return;
        }

        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const state = build_setting_item_state(def, this.scope_, config.inspect(def.key));
        const current_str = typeof state.value === 'string' ? state.value : '';
        const existing_parts = current_str
            .split(';')
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
        const workspace_root = get_workspace_root() ?? '';
        const initial_path =
            def.type === 'path'
                ? current_str.trim() || workspace_root
                : existing_parts[0] || workspace_root;

        const default_uri = initial_path ? vscode.Uri.file(initial_path) : undefined;
        const picked = await pick_folder_dialog(default_uri);
        if (!picked) {
            return;
        }

        const workspace_paths =
            vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
        const remapped = remap_unc_path_to_local_symlink(picked, [
            current_str,
            ...existing_parts,
            workspace_root,
            ...workspace_paths,
        ]);

        if (def.type === 'path') {
            await this.update_setting_(def.key, remapped, true);
            return;
        }

        const duplicate = existing_parts.some(
            (part) => part.toLowerCase() === remapped.toLowerCase()
        );
        const next_parts = duplicate ? existing_parts : [...existing_parts, remapped];
        await this.update_setting_(def.key, next_parts.join(';'), true);
    }

    private async open_settings_json_(): Promise<void> {
        let target_file = '';
        if (this.scope_ === 'workspace') {
            const workspace_root = get_workspace_root();
            if (!workspace_root) {
                vscode.window.showWarningMessage(
                    t('Open a folder first to edit Workspace settings.')
                );
                return;
            }
            target_file = path.join(workspace_root, '.vscode', 'settings.json');
            try {
                if (!fs.existsSync(target_file)) {
                    fs.mkdirSync(path.dirname(target_file), { recursive: true });
                    fs.writeFileSync(target_file, '{}\r\n', 'utf8');
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(t('Failed to open settings.json: {0}', message));
                return;
            }
        } else {
            target_file = resolve_user_settings_json_path(this.context_.globalStorageUri.fsPath);
            if (!target_file) {
                vscode.window.showWarningMessage(
                    t('Could not locate settings.json for the current scope.')
                );
                return;
            }
            try {
                if (!fs.existsSync(target_file)) {
                    if (!fs.existsSync(path.dirname(target_file))) {
                        vscode.window.showWarningMessage(
                            t('Could not locate settings.json for the current scope.')
                        );
                        return;
                    }
                    fs.writeFileSync(target_file, '{}\r\n', 'utf8');
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(t('Failed to open settings.json: {0}', message));
                return;
            }
        }

        try {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target_file));
            await vscode.window.showTextDocument(doc, { preview: false });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(t('Failed to open settings.json: {0}', message));
        }
    }

    private get_html_(webview: vscode.Webview): string {
        const nonce = get_webview_nonce();
        const ui = get_settings_webview_strings();
        const ui_json = JSON.stringify(ui).replace(/</g, '\\u003c');

        const body = `
<style nonce="${nonce}">
body {
    max-width: 920px;
    margin: 0 auto;
    padding: 20px 28px 40px;
}
.settings-header {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--vscode-editor-background);
    padding: 4px 0 14px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
    margin-bottom: 18px;
}
.header-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 12px;
}
.header-title {
    font-size: 1.35em;
    font-weight: 600;
    margin: 0 0 4px 0;
}
.header-subtitle {
    margin: 0;
    color: var(--vscode-descriptionForeground);
    font-size: 0.92em;
}
.toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}
.scope-tabs {
    display: inline-flex;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
    gap: 4px;
}
.scope-tab {
    background: transparent;
    color: var(--vscode-descriptionForeground);
    border: none;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    padding: 6px 12px;
    font-weight: 500;
}
.scope-tab:hover:not(:disabled) {
    background: transparent;
    color: var(--vscode-foreground);
}
.scope-tab.active {
    color: var(--vscode-foreground);
    border-bottom-color: var(--vscode-textLink-foreground, #3794ff);
}
.search-wrap {
    flex: 1 1 260px;
    max-width: 420px;
}
.search-wrap input[type="text"] {
    width: 100%;
}
.group-section {
    margin-bottom: 22px;
}
.group-title {
    font-size: 1.08em;
    font-weight: 600;
    margin: 0 0 10px 0;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
}
.setting-item {
    padding: 10px 12px;
    border-left: 2px solid transparent;
    border-radius: 3px;
    margin-bottom: 6px;
}
.setting-item:hover {
    background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.08));
}
.setting-item.modified {
    border-left-color: var(--vscode-settings-modifiedItemIndicator, var(--vscode-textLink-foreground, #3794ff));
}
.setting-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
}
.setting-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}
.setting-title {
    font-weight: 600;
}
.setting-key {
    font-family: var(--vscode-editor-font-family);
    font-size: 0.85em;
    color: var(--vscode-descriptionForeground);
}
.setting-pill {
    font-size: 0.78em;
    padding: 1px 6px;
    border-radius: 9px;
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
}
.setting-pill.inherited {
    background: transparent;
    border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.4));
    color: var(--vscode-descriptionForeground);
}
.setting-desc {
    margin: 0 0 8px 0;
    color: var(--vscode-descriptionForeground);
    font-size: 0.92em;
    line-height: 1.45;
}
.setting-control {
    display: flex;
    align-items: center;
    gap: 8px;
}
.setting-control input[type="text"],
.setting-control input[type="number"] {
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--radius);
    padding: 6px 8px;
    font-family: inherit;
    font-size: inherit;
}
.setting-control input[type="text"] {
    flex: 1 1 auto;
    min-width: 240px;
}
.setting-control input[type="number"] {
    width: 140px;
}
.checkbox-label {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--vscode-foreground);
    cursor: pointer;
}
.reset-btn {
    padding: 3px 8px;
    font-size: 0.85em;
}
.env-editor {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: 680px;
}
.env-row {
    display: flex;
    gap: 8px;
    align-items: center;
}
.env-row input[type="text"] {
    flex: 1 1 0;
    min-width: 120px;
}
.env-empty {
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
}
.empty-state {
    padding: 24px 12px;
    color: var(--vscode-descriptionForeground);
}
</style>

<div class="settings-header">
    <div class="header-top">
        <div>
            <h1 class="header-title" id="panelTitle"></h1>
            <p class="header-subtitle" id="panelSubtitle"></p>
        </div>
        <button class="secondary" id="btnOpenJson"></button>
    </div>
    <div class="toolbar-row">
        <div class="scope-tabs">
            <button class="scope-tab" id="tabUser"></button>
            <button class="scope-tab" id="tabWorkspace"></button>
        </div>
        <div class="search-wrap">
            <input type="text" id="searchInput">
        </div>
    </div>
</div>
<div id="settingsContainer"></div>

<script nonce="${nonce}">
(function() {
    const vscode = acquireVsCodeApi();
    const ui = ${ui_json};
    const GROUP_ORDER = ['build', 'run_env', 'catalog', 'debug', 'format'];

    const panelTitle = document.getElementById('panelTitle');
    const panelSubtitle = document.getElementById('panelSubtitle');
    const btnOpenJson = document.getElementById('btnOpenJson');
    const tabUser = document.getElementById('tabUser');
    const tabWorkspace = document.getElementById('tabWorkspace');
    const searchInput = document.getElementById('searchInput');
    const settingsContainer = document.getElementById('settingsContainer');

    panelTitle.textContent = ui.title;
    panelSubtitle.textContent = ui.subtitle;
    btnOpenJson.textContent = ui.open_json_button;
    tabUser.textContent = ui.scope_user;
    tabWorkspace.textContent = ui.scope_workspace;
    searchInput.placeholder = ui.search_placeholder;

    let state = {
        scope: 'user',
        has_workspace: false,
        workspace_root: '',
        items: [],
    };
    let searchQuery = '';

    function getActiveSettingInputKey() {
        const active = document.activeElement;
        if (!active || !settingsContainer.contains(active) || active.tagName !== 'INPUT') {
            return null;
        }
        const host = active.closest('[data-setting-key]');
        return host ? host.getAttribute('data-setting-key') : null;
    }

    function commitEnvMap(key, rows) {
        const nextMap = {};
        for (const row of rows) {
            const name = row.name.trim();
            if (!name) {
                continue;
            }
            nextMap[name] = row.value;
        }
        const nextList = Object.entries(nextMap).map(([name, value]) => name + '=' + value);
        vscode.postMessage({
            type: 'updateSetting',
            payload: { key: key, value: nextList },
        });
    }

    function createResetButton(item) {
        if (!item.is_modified) {
            return null;
        }
        const btn = document.createElement('button');
        btn.className = 'secondary reset-btn';
        btn.textContent = '↺ ' + ui.reset_button;
        btn.addEventListener('click', () => {
            vscode.postMessage({ type: 'resetSetting', payload: { key: item.key } });
        });
        return btn;
    }

    function parseEnvPairs(rawValue) {
        if (Array.isArray(rawValue)) {
            const pairs = [];
            for (const item of rawValue) {
                if (typeof item === 'string') {
                    const text = item.trim().replace(/^set\s+/i, '');
                    const eq = text.indexOf('=');
                    if (eq <= 0) {
                        continue;
                    }
                    const name = text.slice(0, eq).trim();
                    if (name) {
                        pairs.push({ name: name, value: text.slice(eq + 1) });
                    }
                } else if (item && typeof item === 'object' && typeof item.name === 'string') {
                    const name = item.name.trim();
                    if (name) {
                        pairs.push({ name: name, value: String(item.value ?? '') });
                    }
                }
            }
            return pairs;
        }
        if (rawValue && typeof rawValue === 'object') {
            return Object.entries(rawValue)
                .map(([name, value]) => ({
                    name: String(name).trim(),
                    value: String(value ?? ''),
                }))
                .filter((pair) => pair.name.length > 0);
        }
        return [];
    }

    function buildEnvEditor(item) {
        const wrapper = document.createElement('div');
        wrapper.className = 'env-editor';

        const pairs = parseEnvPairs(item.value);

        if (pairs.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'env-empty';
            empty.textContent = ui.env_empty_hint;
            wrapper.appendChild(empty);
        }

        pairs.forEach((pair, index) => {
            const row = document.createElement('div');
            row.className = 'env-row';

            const nameInput = document.createElement('input');
            nameInput.type = 'text';
            nameInput.value = pair.name;
            nameInput.placeholder = ui.env_name_placeholder;

            const valueInput = document.createElement('input');
            valueInput.type = 'text';
            valueInput.value = pair.value;
            valueInput.placeholder = ui.env_value_placeholder;

            const applyRowEdit = () => {
                pairs[index] = { name: nameInput.value, value: valueInput.value };
                commitEnvMap(item.key, pairs);
            };
            nameInput.addEventListener('change', applyRowEdit);
            valueInput.addEventListener('change', applyRowEdit);

            const removeBtn = document.createElement('button');
            removeBtn.className = 'secondary';
            removeBtn.textContent = '×';
            removeBtn.title = ui.env_remove_title;
            removeBtn.addEventListener('click', () => {
                const updated = pairs.filter((_, idx) => idx !== index);
                commitEnvMap(item.key, updated);
            });

            row.appendChild(nameInput);
            row.appendChild(valueInput);
            row.appendChild(removeBtn);
            wrapper.appendChild(row);
        });

        const addRow = document.createElement('div');
        addRow.className = 'env-row';

        const newNameInput = document.createElement('input');
        newNameInput.type = 'text';
        newNameInput.placeholder = ui.env_name_placeholder;

        const newValueInput = document.createElement('input');
        newValueInput.type = 'text';
        newValueInput.placeholder = ui.env_value_placeholder;

        const addBtn = document.createElement('button');
        addBtn.className = 'secondary';
        addBtn.textContent = ui.env_add_button;
        addBtn.addEventListener('click', () => {
            const name = newNameInput.value.trim();
            if (!name) {
                newNameInput.focus();
                return;
            }
            const nextPairs = pairs.filter((entry) => entry.name.trim() !== name);
            nextPairs.push({ name: name, value: newValueInput.value });
            newNameInput.value = '';
            newValueInput.value = '';
            commitEnvMap(item.key, nextPairs);
        });

        addRow.appendChild(newNameInput);
        addRow.appendChild(newValueInput);
        addRow.appendChild(addBtn);
        wrapper.appendChild(addRow);
        return wrapper;
    }

    function updateBadgesForRow(rowEl, item) {
        rowEl.className = 'setting-item' + (item.is_modified ? ' modified' : '');
        const titleWrap = rowEl.querySelector('.setting-title-wrap');
        if (titleWrap) {
            const oldPills = titleWrap.querySelectorAll('.setting-pill');
            oldPills.forEach((pill) => pill.remove());
            if (item.is_modified) {
                const pill = document.createElement('span');
                pill.className = 'setting-pill';
                pill.textContent = ui.modified_badge;
                titleWrap.appendChild(pill);
            } else if (item.inherited_from === 'user') {
                const pill = document.createElement('span');
                pill.className = 'setting-pill inherited';
                pill.textContent = ui.inherited_badge;
                titleWrap.appendChild(pill);
            }
        }
        const head = rowEl.querySelector('.setting-head');
        if (head) {
            const oldReset = head.querySelector('.reset-btn');
            if (oldReset) {
                oldReset.remove();
            }
            const resetBtn = createResetButton(item);
            if (resetBtn) {
                head.appendChild(resetBtn);
            }
        }
    }

    function createSettingRow(item) {
        const meta = ui.items[item.key] || { title: item.key, description: '' };
        const row = document.createElement('div');
        row.className = 'setting-item' + (item.is_modified ? ' modified' : '');
        row.setAttribute('data-setting-key', item.key);

        const head = document.createElement('div');
        head.className = 'setting-head';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'setting-title-wrap';

        const titleEl = document.createElement('span');
        titleEl.className = 'setting-title';
        titleEl.textContent = meta.title;

        const keyEl = document.createElement('span');
        keyEl.className = 'setting-key';
        keyEl.textContent = 'caaComposer.' + item.key;

        titleWrap.appendChild(titleEl);
        titleWrap.appendChild(keyEl);
        head.appendChild(titleWrap);
        row.appendChild(head);
        updateBadgesForRow(row, item);

        if (meta.description) {
            const descEl = document.createElement('p');
            descEl.className = 'setting-desc';
            descEl.textContent = meta.description;
            row.appendChild(descEl);
        }

        if (item.type === 'env_map') {
            row.appendChild(buildEnvEditor(item));
            return row;
        }

        const control = document.createElement('div');
        control.className = 'setting-control';

        if (item.type === 'boolean') {
            const label = document.createElement('label');
            label.className = 'checkbox-label';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = Boolean(item.value);
            checkbox.addEventListener('change', () => {
                vscode.postMessage({
                    type: 'updateSetting',
                    payload: { key: item.key, value: checkbox.checked },
                });
            });
            const text = document.createElement('span');
            text.textContent = meta.title;
            label.appendChild(checkbox);
            label.appendChild(text);
            control.appendChild(label);
        } else if (item.type === 'number') {
            const input = document.createElement('input');
            input.type = 'number';
            if (typeof item.min === 'number') {
                input.min = String(item.min);
            }
            input.value = String(item.value);
            input.addEventListener('change', () => {
                vscode.postMessage({
                    type: 'updateSetting',
                    payload: { key: item.key, value: Number(input.value) },
                });
            });
            control.appendChild(input);
        } else {
            const input = document.createElement('input');
            input.type = 'text';
            input.value = typeof item.value === 'string' ? item.value : String(item.value ?? '');
            input.addEventListener('change', () => {
                vscode.postMessage({
                    type: 'updateSetting',
                    payload: { key: item.key, value: input.value },
                });
            });
            control.appendChild(input);

            if (item.type === 'path' || item.type === 'paths') {
                const pickBtn = document.createElement('button');
                pickBtn.className = 'secondary';
                pickBtn.textContent = item.type === 'paths' ? '+ …' : '…';
                pickBtn.title =
                    item.type === 'paths' ? ui.append_folder_title : ui.choose_folder_title;
                pickBtn.addEventListener('click', () => {
                    vscode.postMessage({ type: 'pickPath', payload: { key: item.key } });
                });
                control.appendChild(pickBtn);
            }
        }

        row.appendChild(control);
        return row;
    }

    function matchesSearch(item, query) {
        if (!query) {
            return true;
        }
        const meta = ui.items[item.key] || { title: item.key, description: '' };
        const groupTitle = ui.groups[item.group] || '';
        const haystack = [
            'caaComposer.' + item.key,
            meta.title,
            meta.description,
            groupTitle,
        ]
            .join(' ')
            .toLowerCase();
        return haystack.includes(query);
    }

    function render(forceSync) {
        tabUser.classList.toggle('active', state.scope === 'user');
        tabWorkspace.classList.toggle('active', state.scope === 'workspace');
        tabWorkspace.disabled = !state.has_workspace;
        tabWorkspace.title = state.has_workspace
            ? state.workspace_root
            : ui.no_workspace_hint;

        const activeKey = forceSync ? null : getActiveSettingInputKey();
        if (activeKey) {
            const itemByKey = new Map(state.items.map((item) => [item.key, item]));
            const rowEls = settingsContainer.querySelectorAll('[data-setting-key]');
            rowEls.forEach((rowEl) => {
                const key = rowEl.getAttribute('data-setting-key');
                const item = key ? itemByKey.get(key) : null;
                if (!item) {
                    return;
                }
                updateBadgesForRow(rowEl, item);
                if (key === activeKey) {
                    return;
                }
                if (item.type === 'env_map') {
                    const oldEnv = rowEl.querySelector('.env-editor');
                    if (oldEnv) {
                        oldEnv.replaceWith(buildEnvEditor(item));
                    }
                    return;
                }
                const input = rowEl.querySelector('.setting-control input');
                if (!input) {
                    return;
                }
                if (item.type === 'boolean') {
                    input.checked = Boolean(item.value);
                } else {
                    input.value = typeof item.value === 'string' ? item.value : String(item.value ?? '');
                }
            });
            return;
        }

        const q = searchQuery.trim().toLowerCase();
        settingsContainer.innerHTML = '';

        let totalRendered = 0;
        GROUP_ORDER.forEach((groupId) => {
            const groupItems = state.items.filter(
                (item) => item.group === groupId && matchesSearch(item, q)
            );
            if (groupItems.length === 0) {
                return;
            }

            const section = document.createElement('section');
            section.className = 'group-section';

            const heading = document.createElement('h2');
            heading.className = 'group-title';
            heading.textContent = ui.groups[groupId] || groupId;
            section.appendChild(heading);

            groupItems.forEach((item) => {
                section.appendChild(createSettingRow(item));
                totalRendered++;
            });

            settingsContainer.appendChild(section);
        });

        if (totalRendered === 0) {
            const empty = document.createElement('div');
            empty.className = 'empty-state';
            empty.textContent = ui.no_results;
            settingsContainer.appendChild(empty);
        }
    }

    window.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'state') {
            const payload = event.data.payload;
            const forceSync = Boolean(payload.force_sync);
            state = {
                scope: payload.scope || 'user',
                has_workspace: Boolean(payload.has_workspace),
                workspace_root: payload.workspace_root || '',
                items: Array.isArray(payload.items) ? payload.items : [],
            };
            render(forceSync);
        }
    });

    tabUser.addEventListener('click', () => {
        if (state.scope !== 'user') {
            vscode.postMessage({ type: 'setScope', payload: { scope: 'user' } });
        }
    });

    tabWorkspace.addEventListener('click', () => {
        if (state.has_workspace && state.scope !== 'workspace') {
            vscode.postMessage({ type: 'setScope', payload: { scope: 'workspace' } });
        }
    });

    searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value;
        render(true);
    });

    btnOpenJson.addEventListener('click', () => {
        vscode.postMessage({ type: 'openSettingsJson' });
    });

    vscode.postMessage({ type: 'ready' });
})();
</script>`;

        return wrap_webview_html(webview, body, nonce);
    }
}
