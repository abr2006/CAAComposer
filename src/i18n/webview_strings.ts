import { t } from './t';

export interface BuildlinkWebviewStrings {
    source_placeholder: string;
    target_placeholder: string;
    pick_folder_title: string;
    restore_filter_title: string;
    recurse_subfolders: string;
    recurse_subfolders_hint: string;
    list_context_hint: string;
    open_git_button: string;
    open_git_hint: string;
}

export interface FormatWebviewStrings {
    workspace_label: string;
    workspace_not_open: string;
    subfolders_label: string;
    description: string;
    select_all: string;
    clear_all: string;
    refresh: string;
    format_selected: string;
    no_subfolders: string;
    waiting: string;
    formatting: string;
}

export interface CleanupWebviewStrings {
    workspace_label: string;
    workspace_not_open: string;
    description: string;
    column_win_b64: string;
    column_contents: string;
    refresh: string;
    empty: string;
    items_suffix: string;
    no_win_b64: string;
    waiting: string;
    result_summary: string;
}

export interface SettingsItemStrings {
    title: string;
    description: string;
}

export interface SettingsWebviewStrings {
    title: string;
    subtitle: string;
    scope_user: string;
    scope_workspace: string;
    no_workspace_hint: string;
    open_json_button: string;
    search_placeholder: string;
    reset_button: string;
    modified_badge: string;
    inherited_badge: string;
    choose_folder_title: string;
    append_folder_title: string;
    no_results: string;
    env_name_placeholder: string;
    env_value_placeholder: string;
    env_add_button: string;
    env_remove_title: string;
    env_empty_hint: string;
    groups: Record<'build' | 'run_env' | 'catalog' | 'debug' | 'format', string>;
    items: Record<string, SettingsItemStrings>;
}

export function get_buildlink_webview_strings(): BuildlinkWebviewStrings {
    return {
        source_placeholder: t('Source folder path'),
        target_placeholder: t('Target folder path'),
        pick_folder_title: t('Choose folder'),
        restore_filter_title: t('Restore default filter'),
        recurse_subfolders: t('Search subfolders'),
        recurse_subfolders_hint: t('When unchecked, only the first level under Source is searched'),
        list_context_hint: t('Right-click list: Clear / Copy'),
        open_git_button: t('Open Git Repos'),
        open_git_hint: t(
            'Briefly open probe files in each Target symlink source folder so Git repos appear in Source Control'
        ),
    };
}

export function get_format_webview_strings(): FormatWebviewStrings {
    return {
        workspace_label: t('Workspace:'),
        workspace_not_open: t('Not open'),
        subfolders_label: t('Subfolders'),
        description: t('Check subfolders under the workspace root to format their .cpp and .h files.'),
        select_all: t('Select all'),
        clear_all: t('Clear all'),
        refresh: t('Refresh'),
        format_selected: t('Format selected C++/H'),
        no_subfolders: t('No subfolders found in the workspace.'),
        waiting: t('Waiting for action…'),
        formatting: t('Formatting C++ sources…'),
    };
}

export function get_cleanup_webview_strings(): CleanupWebviewStrings {
    return {
        workspace_label: t('Workspace:'),
        workspace_not_open: t('Not open'),
        description: t('Find all win_b64 folders in the workspace and delete them.'),
        column_win_b64: t('win_b64'),
        column_contents: t('Contents'),
        refresh: t('Refresh'),
        empty: t('Empty'),
        items_suffix: t('item(s)'),
        no_win_b64: t('No win_b64 directories found'),
        waiting: t('Waiting for action…'),
        result_summary: t('Done: removed {0} item(s), {1} failure(s)'),
    };
}

export function get_settings_webview_strings(): SettingsWebviewStrings {
    return {
        title: t('CAA Composer Settings'),
        subtitle: t('Configure RADE, CATIA, Catalog, CNEXT debug, and clang-format options.'),
        scope_user: t('User'),
        scope_workspace: t('Workspace'),
        no_workspace_hint: t('Open a folder first to edit Workspace settings.'),
        open_json_button: t('Open settings.json'),
        search_placeholder: t('Search CAA Composer settings…'),
        reset_button: t('Reset'),
        modified_badge: t('Modified'),
        inherited_badge: t('Inherited from User'),
        choose_folder_title: t('Choose folder'),
        append_folder_title: t('Append folder'),
        no_results: t('No matching settings found.'),
        env_name_placeholder: t('Variable name'),
        env_value_placeholder: t('Value'),
        env_add_button: t('Add'),
        env_remove_title: t('Remove'),
        env_empty_hint: t('No extra environment variables configured.'),
        groups: {
            build: t('Build'),
            run_env: t('Run Environment'),
            catalog: 'Catalog',
            debug: t('Debug (CNEXT)'),
            format: t('Format (clang-format)'),
        },
        items: {
            radePath: {
                title: t('RADE Path'),
                description: t('RADE install root, e.g. C:\\DS\\RADE20'),
            },
            catiaPath: {
                title: t('CATIA Path'),
                description: t(
                    'CATIA paths passed to mkGetPreq during build. Multiple paths are allowed, separated by semicolons. Example: C:\\DS\\B20;E:\\XyRoot\\xy\\XYC\\B20'
                ),
            },
            version: {
                title: t('CATIA / RADE Version'),
                description: t(
                    'CATIA/RADE level for tck_profile.bat (R20 → V5R20_B20; R26 → V5_6R2016_B26). You may paste a full TCK name. If unset, read from RADE TCK/Install.txt.'
                ),
            },
            runMkRtv: {
                title: t('Run mkrtv after build'),
                description: t('Run mkrtv.bat after build (not during clean)'),
            },
            useDevEnvShell: {
                title: t('Use VS Developer Command Prompt'),
                description: t(
                    'Run RADE build scripts inside the Visual Studio Developer Command Prompt'
                ),
            },
            runEnvironment: {
                title: t('Run Environment'),
                description: t(
                    'Extra environment variables for CAA test run. One NAME=VALUE per item, applied as set NAME=VALUE before mkrun. Example: XXX=X:\\XXX'
                ),
            },
            'catalog.modulePrefix': {
                title: t('Catalog Module Prefix'),
                description: t('Fixed Catalog module name prefix, e.g. XYC'),
            },
            'catalog.frmPattern': {
                title: t('Frm Pattern'),
                description: t('Frm directory glob, e.g. *.Frm'),
            },
            'catalog.catalogPattern': {
                title: t('Catalog Pattern'),
                description: t('Catalog directory glob, e.g. *.Catalog.m'),
            },
            'catalog.catfctPattern': {
                title: t('CATfct Pattern'),
                description: t('CATfct resource glob, e.g. *.Feature.CATfct'),
            },
            'catalog.catspecsPattern': {
                title: t('CATSpecs Pattern'),
                description: t('CATSpecs resource glob, e.g. *.Feature.CATSpecs'),
            },
            'debug.autoSetupLaunchJson': {
                title: t('Auto Setup launch.json'),
                description: t(
                    'On build, write .vscode/launch.json with Attach to CATIA CNEXT when missing'
                ),
            },
            'debug.autoAttachOnTestRun': {
                title: t('Auto Attach on Test Run'),
                description: t(
                    'After test run, wait for CNEXT.exe and attach the debugger automatically'
                ),
            },
            'debug.processName': {
                title: t('Debug Process Name'),
                description: t('Process name to attach when debugging (default CNEXT.exe)'),
            },
            'debug.attachTimeoutSeconds': {
                title: t('Attach Timeout (seconds)'),
                description: t('Seconds to wait for CNEXT.exe after starting a test run'),
            },
            'format.autoSetupClangFormat': {
                title: t('Auto Setup clang-format'),
                description: t(
                    'On build, write .clang-format and workspace format settings when missing'
                ),
            },
            'format.formatOnSave': {
                title: t('Format on Save'),
                description: t('Enable editor.formatOnSave for C/C++ in .vscode/settings.json'),
            },
        },
    };
}
