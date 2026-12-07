import * as path from 'path';

export type CaaSettingScope = 'user' | 'workspace';

export type CaaSettingType = 'string' | 'boolean' | 'number' | 'path' | 'paths' | 'env_map';

export type CaaSettingGroupId = 'build' | 'run_env' | 'catalog' | 'debug' | 'format';

export type CaaSettingValue = string | boolean | number | string[];

export interface CaaSettingDefinition {
    /** Key without the `caaComposer.` section prefix */
    key: string;
    group: CaaSettingGroupId;
    type: CaaSettingType;
    default_value: CaaSettingValue;
    min?: number;
}

export interface InspectedSettingValue<T = unknown> {
    globalValue?: T;
    workspaceValue?: T;
    workspaceFolderValue?: T;
}

export interface CaaSettingItemState {
    key: string;
    group: CaaSettingGroupId;
    type: CaaSettingType;
    value: CaaSettingValue;
    default_value: CaaSettingValue;
    min?: number;
    is_modified: boolean;
    inherited_from?: 'user';
}

export const CAA_SETTING_DEFINITIONS: readonly CaaSettingDefinition[] = [
    { key: 'radePath', group: 'build', type: 'path', default_value: '' },
    { key: 'catiaPath', group: 'build', type: 'paths', default_value: '' },
    { key: 'version', group: 'build', type: 'string', default_value: 'R20' },
    { key: 'runMkRtv', group: 'build', type: 'boolean', default_value: true },
    { key: 'useDevEnvShell', group: 'build', type: 'boolean', default_value: true },
    { key: 'runEnvironment', group: 'run_env', type: 'env_map', default_value: [] },
    { key: 'catalog.modulePrefix', group: 'catalog', type: 'string', default_value: 'XYC' },
    { key: 'catalog.frmPattern', group: 'catalog', type: 'string', default_value: '*.Frm' },
    { key: 'catalog.catalogPattern', group: 'catalog', type: 'string', default_value: '*.Catalog.m' },
    { key: 'catalog.catfctPattern', group: 'catalog', type: 'string', default_value: '*.Feature.CATfct' },
    { key: 'catalog.catspecsPattern', group: 'catalog', type: 'string', default_value: '*.Feature.CATSpecs' },
    { key: 'debug.autoSetupLaunchJson', group: 'debug', type: 'boolean', default_value: true },
    { key: 'debug.autoAttachOnTestRun', group: 'debug', type: 'boolean', default_value: true },
    { key: 'debug.processName', group: 'debug', type: 'string', default_value: 'CNEXT.exe' },
    { key: 'debug.attachTimeoutSeconds', group: 'debug', type: 'number', default_value: 120, min: 10 },
    { key: 'format.autoSetupClangFormat', group: 'format', type: 'boolean', default_value: true },
    { key: 'format.formatOnSave', group: 'format', type: 'boolean', default_value: true },
];

const DEFINITIONS_BY_KEY = new Map<string, CaaSettingDefinition>(
    CAA_SETTING_DEFINITIONS.map((def) => [def.key, def])
);

export function find_setting_definition(key: string): CaaSettingDefinition | undefined {
    return DEFINITIONS_BY_KEY.get(key);
}

/**
 * 规范化 runEnvironment 配置值（兼容键值对象、{name, value} 数组以及 "NAME=VALUE" 字符串数组）
 */
export function normalize_run_environment_value(raw: unknown): Record<string, string> {
    const result: Record<string, string> = {};

    if (Array.isArray(raw)) {
        for (const item of raw) {
            if (typeof item === 'string') {
                const text = item.trim().replace(/^set\s+/i, '');
                const eq = text.indexOf('=');
                if (eq <= 0) {
                    continue;
                }
                const name = text.slice(0, eq).trim();
                if (name) {
                    result[name] = text.slice(eq + 1);
                }
                continue;
            }
            if (!item || typeof item !== 'object') {
                continue;
            }
            const record = item as { name?: unknown; value?: unknown };
            const name = typeof record.name === 'string' ? record.name.trim() : '';
            if (!name || typeof record.value !== 'string') {
                continue;
            }
            result[name] = record.value;
        }
        return result;
    }

    if (!raw || typeof raw !== 'object') {
        return result;
    }

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const name = key.trim();
        if (!name || typeof value !== 'string') {
            continue;
        }
        result[name] = value;
    }

    return result;
}

/**
 * 将环境变量映射或列表序列化为 package.json 规范的 "NAME=VALUE" 字符串数组
 */
export function serialize_run_environment_entries(raw: unknown): string[] {
    const map = normalize_run_environment_value(raw);
    return Object.entries(map).map(([name, value]) => `${name}=${value}`);
}

/**
 * 按设置定义规范化配置值
 */
export function normalize_setting_value(def: CaaSettingDefinition, raw: unknown): CaaSettingValue {
    switch (def.type) {
        case 'boolean':
            if (typeof raw === 'boolean') {
                return raw;
            }
            if (typeof raw === 'string') {
                const lower = raw.trim().toLowerCase();
                if (lower === 'true') {
                    return true;
                }
                if (lower === 'false') {
                    return false;
                }
            }
            return Boolean(raw);
        case 'number': {
            const parsed =
                typeof raw === 'number'
                    ? raw
                    : typeof raw === 'string' && raw.trim() !== ''
                      ? Number(raw.trim())
                      : Number.NaN;
            if (!Number.isFinite(parsed)) {
                return def.default_value;
            }
            if (def.min !== undefined && parsed < def.min) {
                return def.min;
            }
            return parsed;
        }
        case 'env_map':
            return serialize_run_environment_entries(raw);
        case 'string':
        case 'path':
        case 'paths':
            if (typeof raw === 'string') {
                return raw;
            }
            if (raw === undefined || raw === null) {
                return def.default_value;
            }
            return String(raw);
    }
}

/**
 * 根据作用域与 inspect 结果计算单条设置项的展示状态
 */
export function build_setting_item_state(
    def: CaaSettingDefinition,
    scope: CaaSettingScope,
    inspected?: InspectedSettingValue
): CaaSettingItemState {
    const default_value = normalize_setting_value(def, def.default_value);

    if (scope === 'workspace') {
        const has_workspace_value = inspected?.workspaceValue !== undefined;
        const has_global_value = inspected?.globalValue !== undefined;
        const raw_value = has_workspace_value
            ? inspected?.workspaceValue
            : has_global_value
              ? inspected?.globalValue
              : def.default_value;

        return {
            key: def.key,
            group: def.group,
            type: def.type,
            value: normalize_setting_value(def, raw_value),
            default_value,
            min: def.min,
            is_modified: has_workspace_value,
            inherited_from: !has_workspace_value && has_global_value ? 'user' : undefined,
        };
    }

    const has_global_value = inspected?.globalValue !== undefined;
    const raw_value = has_global_value ? inspected?.globalValue : def.default_value;

    return {
        key: def.key,
        group: def.group,
        type: def.type,
        value: normalize_setting_value(def, raw_value),
        default_value,
        min: def.min,
        is_modified: has_global_value,
        inherited_from: undefined,
    };
}

/**
 * 从扩展 globalStorageUri 路径推导当前 Profile 的用户 settings.json 路径
 */
export function resolve_user_settings_json_path(global_storage_fs_path: string): string {
    const trimmed = global_storage_fs_path.trim();
    if (!trimmed) {
        return '';
    }
    return path.resolve(trimmed, '..', '..', 'settings.json');
}
