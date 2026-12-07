import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
    build_setting_item_state,
    CAA_SETTING_DEFINITIONS,
    find_setting_definition,
    normalize_run_environment_value,
    normalize_setting_value,
    resolve_user_settings_json_path,
    serialize_run_environment_entries,
} from '../config/caa_settings_model';

suite('CAA Settings Model Test Suite', () => {
    test('definitions match package.json contributes.configuration.properties 1-to-1', () => {
        const package_json_path = path.resolve(__dirname, '..', '..', 'package.json');
        const package_json = JSON.parse(fs.readFileSync(package_json_path, 'utf8')) as {
            contributes: {
                configuration: {
                    properties: Record<
                        string,
                        { type?: string; default?: unknown; minimum?: number }
                    >;
                };
            };
        };

        const props = package_json.contributes.configuration.properties;
        const package_keys = Object.keys(props)
            .map((full_key) => full_key.replace(/^caaComposer\./, ''))
            .sort();
        const def_keys = CAA_SETTING_DEFINITIONS.map((def) => def.key).sort();

        assert.deepStrictEqual(def_keys, package_keys);

        for (const [full_key, schema] of Object.entries(props)) {
            const short_key = full_key.replace(/^caaComposer\./, '');
            const def = find_setting_definition(short_key);
            assert.ok(def, `Missing definition for ${full_key}`);
            assert.deepStrictEqual(def.default_value, schema.default);
            if (typeof schema.minimum === 'number') {
                assert.strictEqual(def.min, schema.minimum);
            }
        }
    });

    test('build_setting_item_state computes user and workspace scopes with inheritance', () => {
        const version_def = find_setting_definition('version');
        assert.ok(version_def);

        // User scope: default vs overridden
        const user_default = build_setting_item_state(version_def, 'user', {});
        assert.strictEqual(user_default.value, 'R20');
        assert.strictEqual(user_default.is_modified, false);
        assert.strictEqual(user_default.inherited_from, undefined);

        const user_set = build_setting_item_state(version_def, 'user', {
            globalValue: 'R26',
            workspaceValue: 'R28',
        });
        assert.strictEqual(user_set.value, 'R26');
        assert.strictEqual(user_set.is_modified, true);
        assert.strictEqual(user_set.inherited_from, undefined);

        // Workspace scope: inherits globalValue when workspaceValue is undefined
        const ws_inherited = build_setting_item_state(version_def, 'workspace', {
            globalValue: 'R26',
        });
        assert.strictEqual(ws_inherited.value, 'R26');
        assert.strictEqual(ws_inherited.is_modified, false);
        assert.strictEqual(ws_inherited.inherited_from, 'user');

        // Workspace scope: overrides user value when workspaceValue is set
        const ws_override = build_setting_item_state(version_def, 'workspace', {
            globalValue: 'R26',
            workspaceValue: 'V5R20_B20',
        });
        assert.strictEqual(ws_override.value, 'V5R20_B20');
        assert.strictEqual(ws_override.is_modified, true);
        assert.strictEqual(ws_override.inherited_from, undefined);
    });

    test('normalize_run_environment_value handles object, legacy arrays, and empty keys', () => {
        assert.deepStrictEqual(
            normalize_run_environment_value({
                '  FOO ': 'bar',
                '': 'ignored',
                '   ': 'ignored2',
                NUM: 123,
            }),
            { FOO: 'bar' }
        );

        assert.deepStrictEqual(
            normalize_run_environment_value([
                { name: ' PATH_A ', value: 'E:\\A' },
                { name: '', value: 'bad' },
                'set PATH_B=E:\\B=1',
                'PATH_C = C:\\Temp',
                'INVALID_NO_EQUALS',
            ]),
            {
                PATH_A: 'E:\\A',
                PATH_B: 'E:\\B=1',
                PATH_C: ' C:\\Temp',
            }
        );

        assert.deepStrictEqual(normalize_run_environment_value(null), {});

        assert.deepStrictEqual(
            serialize_run_environment_entries({ ' FOO ': 'bar', '': 'skip', BAZ: 'X:\\1' }),
            ['FOO=bar', 'BAZ=X:\\1']
        );
        assert.deepStrictEqual(
            serialize_run_environment_entries(['set A=1', 'B=2=3']),
            ['A=1', 'B=2=3']
        );

        const env_def = find_setting_definition('runEnvironment');
        assert.ok(env_def);
        assert.deepStrictEqual(normalize_setting_value(env_def, { FOO: 'bar' }), ['FOO=bar']);
        const env_default = build_setting_item_state(env_def, 'user', {});
        assert.deepStrictEqual(env_default.value, []);
        assert.deepStrictEqual(env_default.default_value, []);
        assert.strictEqual(env_default.is_modified, false);
        const env_user_set = build_setting_item_state(env_def, 'user', {
            globalValue: ['A=1', 'B=2=3'],
        });
        assert.deepStrictEqual(env_user_set.value, ['A=1', 'B=2=3']);
        assert.deepStrictEqual(env_user_set.default_value, []);
        assert.strictEqual(env_user_set.is_modified, true);
        const env_ws = build_setting_item_state(env_def, 'workspace', {
            globalValue: ['FOO=1'],
        });
        assert.deepStrictEqual(env_ws.value, ['FOO=1']);
        assert.strictEqual(env_ws.is_modified, false);
        assert.strictEqual(env_ws.inherited_from, 'user');
    });

    test('normalize_setting_value clamps numbers and falls back on NaN', () => {
        const timeout_def = find_setting_definition('debug.attachTimeoutSeconds');
        assert.ok(timeout_def);

        assert.strictEqual(normalize_setting_value(timeout_def, 3), 10);
        assert.strictEqual(normalize_setting_value(timeout_def, '5'), 10);
        assert.strictEqual(normalize_setting_value(timeout_def, '45'), 45);
        assert.strictEqual(normalize_setting_value(timeout_def, 'not-a-number'), 120);
        assert.strictEqual(normalize_setting_value(timeout_def, ''), 120);

        const bool_def = find_setting_definition('runMkRtv');
        assert.ok(bool_def);
        assert.strictEqual(normalize_setting_value(bool_def, false), false);
        assert.strictEqual(normalize_setting_value(bool_def, 'false'), false);
        assert.strictEqual(normalize_setting_value(bool_def, 'true'), true);
    });

    test('resolve_user_settings_json_path handles default and custom profile paths', () => {
        const default_profile_storage = path.join(
            'C:',
            'Users',
            'demo',
            'AppData',
            'Roaming',
            'Cursor',
            'User',
            'globalStorage',
            'yanmiping.caa-composer'
        );
        assert.strictEqual(
            resolve_user_settings_json_path(default_profile_storage),
            path.join(
                'C:',
                'Users',
                'demo',
                'AppData',
                'Roaming',
                'Cursor',
                'User',
                'settings.json'
            )
        );

        const custom_profile_storage = path.join(
            'C:',
            'Users',
            'demo',
            'AppData',
            'Roaming',
            'Cursor',
            'User',
            'profiles',
            'abc123',
            'globalStorage',
            'yanmiping.caa-composer'
        );
        assert.strictEqual(
            resolve_user_settings_json_path(custom_profile_storage),
            path.join(
                'C:',
                'Users',
                'demo',
                'AppData',
                'Roaming',
                'Cursor',
                'User',
                'profiles',
                'abc123',
                'settings.json'
            )
        );

        assert.strictEqual(resolve_user_settings_json_path('   '), '');
    });
});
