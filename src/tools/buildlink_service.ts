import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { t } from '../i18n/t';
import { quote_cmd_string } from '../utils/windows_cmd';

/** 默认文件夹筛选规则（与 XYVBuildlinkTool 一致） */
export const DEFAULT_BUILDLINK_FILTER = '*.Frm,*.Interfaces,*.Tlb';

/** 默认禁用词，匹配到的文件夹将被排除（不收录、不递归） */
export const DEFAULT_BUILDLINK_BAN_WORDS = 'PNX*';

/** 递归扫描时跳过的目录名 */
const EXCLUDED_FOLDER_NAMES = new Set([
    'localinterfaces',
    'publicinterfaces',
    'importedinterfaces',
    'privateinterfaces',
    'toolsdata',
]);

/** mklink 权限不足时的典型输出关键字 */
const MKLINK_PRIVILEGE_HINTS = [
    'sufficient privilege',
    'privilege',
    '权限',
    'elevated',
    '管理员',
];

export function get_mklink_privilege_help(): string {
    return t(
        'mklink /J (directory junction) usually does not need Administrator privileges. If it failed, check that Target is on a local NTFS drive and the path is writable, then retry.'
    );
}

export interface BuildlinkGenerateResult {
    success_count: number;
    fail_count: number;
    fail_messages: string[];
    /** 是否检测到权限不足（需管理员或开发者模式） */
    privilege_denied?: boolean;
}

interface MklinkRunResult {
    exit_code: number;
    output: string;
    privilege_denied: boolean;
}

/**
 * 检查文件夹名是否匹配筛选规则
 * @param folder_name 文件夹名
 * @param filter_text 逗号分隔的筛选规则
 */
export function matches_buildlink_filter(folder_name: string, filter_text: string): boolean {
    return matches_any_pattern_(folder_name, filter_text);
}

/**
 * 检查文件夹名是否命中禁用词
 * @param folder_name 文件夹名
 * @param ban_words_text 逗号分隔的禁用规则
 */
export function matches_buildlink_ban_words(folder_name: string, ban_words_text: string): boolean {
    return matches_any_pattern_(folder_name, ban_words_text);
}

/**
 * 查找符合条件的文件夹，返回带 .\ 前缀的相对路径列表
 * @param source_path 源根目录
 * @param filter_text 筛选规则
 * @param ban_words_text 禁用词规则
 * @param recurse_subfolders 为 false 时只查找源目录的直接子文件夹
 */
export function fetch_buildlink_folders(
    source_path: string,
    filter_text: string,
    ban_words_text: string = DEFAULT_BUILDLINK_BAN_WORDS,
    recurse_subfolders: boolean = true
): string[] {
    const normalized_source = ensure_trailing_separator_(
        path.resolve(strip_win32_device_prefix_(source_path.trim()))
    );
    const results: string[] = [];
    find_folders_(
        normalized_source,
        normalized_source,
        filter_text,
        ban_words_text,
        results,
        recurse_subfolders
    );
    return results;
}

/**
 * 为列表中的相对路径创建目录联接（mklink /J）
 * @param source_root 源根目录
 * @param target_root 目标根目录
 * @param relative_paths 相对路径列表（可含 .\ 前缀）
 */
export function generate_buildlink_symlinks(
    source_root: string,
    target_root: string,
    relative_paths: string[]
): BuildlinkGenerateResult {
    const result: BuildlinkGenerateResult = {
        success_count: 0,
        fail_count: 0,
        fail_messages: [],
    };

    if (relative_paths.length === 0) {
        return result;
    }

    const source_base = ensure_trailing_separator_(path.resolve(source_root.trim()));
    const target_base = ensure_trailing_separator_(path.resolve(target_root.trim()));

    if (!fs.existsSync(target_base)) {
        fs.mkdirSync(target_base, { recursive: true });
    }

    for (const item of relative_paths) {
        try {
            let relative_path = item;
            if (relative_path.startsWith('.\\') || relative_path.startsWith('./')) {
                relative_path = relative_path.substring(2);
            }

            const source_full_path = path.resolve(path.join(source_base, relative_path));
            if (!fs.existsSync(source_full_path) || !fs.statSync(source_full_path).isDirectory()) {
                result.fail_count++;
                result.fail_messages.push(t('Source path does not exist: {0}', relative_path));
                continue;
            }

            let folder_name = path.basename(relative_path);
            if (!folder_name) {
                folder_name = path.basename(source_full_path);
            }

            const target_link_path = format_mklink_path_(path.join(target_base, folder_name));
            const source_path = format_mklink_path_(source_full_path);

            const prepare = prepare_target_for_junction_(target_link_path, source_path);
            if (prepare.status === 'skip') {
                result.success_count++;
                continue;
            }
            if (prepare.status === 'error') {
                result.fail_count++;
                result.fail_messages.push(`${relative_path}: ${prepare.message}`);
                continue;
            }

            const mklink_result = run_mklink_(target_link_path, source_path);
            if (mklink_result.exit_code === 0) {
                result.success_count++;
            } else {
                result.fail_count++;
                if (mklink_result.privilege_denied) {
                    result.privilege_denied = true;
                }
                const detail = mklink_result.output.trim() || `exit ${mklink_result.exit_code}`;
                result.fail_messages.push(`${relative_path}: ${detail}`);
            }
        } catch (error) {
            result.fail_count++;
            const message = error instanceof Error ? error.message : String(error);
            result.fail_messages.push(`${item}: ${message}`);
        }
    }

    return result;
}

/**
 * 将相对路径转为完整源路径
 */
export function resolve_buildlink_full_path(source_root: string, relative_path: string): string {
    let normalized = relative_path;
    if (normalized.startsWith('.\\') || normalized.startsWith('./')) {
        normalized = normalized.substring(2);
    }
    return path.resolve(path.join(source_root.trim(), normalized));
}

/**
 * 读取软链接/目录联接本身记录的直接目标路径（不做最终路径解析，保留路径中的本机符号链接）
 */
export function read_buildlink_target(link_path: string): string | undefined {
    const normalized_link = format_mklink_path_(link_path);
    try {
        const raw_target = fs.readlinkSync(normalized_link);
        const cleaned_target = strip_win32_device_prefix_(raw_target);
        const resolved = path.win32.resolve(path.win32.dirname(normalized_link), cleaned_target);
        return format_mklink_path_(resolved);
    } catch {
        return undefined;
    }
}

/**
 * 当 Windows 文件夹选择框将本机符号链接解析为 UNC 路径时，尝试还原为本机符号链接路径
 * @param picked_path 选择框返回的路径
 * @param hint_paths 参考路径（如当前 Source / Target / 工作区根）
 */
export function remap_unc_path_to_local_symlink(
    picked_path: string,
    hint_paths: string[] = []
): string {
    const trimmed = picked_path.trim();
    if (!trimmed) {
        return picked_path;
    }

    const normalized_picked = format_mklink_path_(strip_win32_device_prefix_(trimmed));
    if (!normalized_picked.startsWith('\\\\')) {
        return picked_path;
    }

    const normalized_lower = normalized_picked.toLowerCase();

    const ancestor_candidates = collect_ancestor_symlink_candidates_(hint_paths);
    const ancestor_match = find_best_symlink_remap_(
        normalized_picked,
        normalized_lower,
        ancestor_candidates
    );
    if (ancestor_match) {
        return ancestor_match;
    }

    const parent_child_candidates = collect_parent_dir_symlink_candidates_(hint_paths);
    const parent_child_match = find_best_symlink_remap_(
        normalized_picked,
        normalized_lower,
        parent_child_candidates
    );
    if (parent_child_match) {
        return parent_child_match;
    }

    return picked_path;
}

/**
 * Buildlink Target 软链接对应的探针项（每个源目录取一个探针文件）
 */
export interface BuildlinkSymlinkProbe {
    /** 软链接解析后的源文件夹 */
    source_path: string;
    /** 源文件夹内的探针文件（真实路径，用于触发 Source Control 识别） */
    probe_path: string;
}

/**
 * 扫描 Target 顶层软链接，在各自源文件夹内挑选探针文件（不去查找 `.git`）
 * @param target_root Buildlink 目标目录（软链接所在处）
 * @return 探针列表（按源路径排序；同一源目录去重）
 */
export function collect_buildlink_symlink_probes(target_root: string): BuildlinkSymlinkProbe[] {
    const target_base = path.resolve(target_root.trim());
    if (!fs.existsSync(target_base)) {
        return [];
    }

    try {
        if (!fs.statSync(target_base).isDirectory()) {
            return [];
        }
    } catch {
        return [];
    }

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(target_base, { withFileTypes: true });
    } catch {
        return [];
    }

    const probes = new Map<string, BuildlinkSymlinkProbe>();
    for (const entry of entries) {
        const link_path = path.join(target_base, entry.name);
        if (!is_directory_symlink_(link_path, entry)) {
            continue;
        }

        // 只读取链接本身指向的目标路径，不做最终路径解析（避免把本机符号链接展开成 UNC）
        const source_path = read_buildlink_target(link_path);
        if (!source_path) {
            continue;
        }

        const key = path.normalize(source_path).toLowerCase();
        if (probes.has(key)) {
            continue;
        }

        // 只在软链接指向的源文件夹内找探针，不沿目录树上溯查找 Git
        const probe_path = find_probe_file_(source_path);
        if (!probe_path) {
            continue;
        }

        probes.set(key, { source_path, probe_path });
    }

    return [...probes.values()].sort((a, b) =>
        a.source_path.localeCompare(b.source_path, undefined, { sensitivity: 'base' })
    );
}

/**
 * 在目录内广度优先查找可用于打开的探针文件（根目录无文件时会递归子文件夹）
 */
function find_probe_file_(root_dir: string, max_depth: number = 8): string | undefined {
    // 探针查找只跳过明显无源码/体积大的目录；保留 PublicInterfaces 等接口目录
    const skip_dirs = new Set([
        '.git',
        'node_modules',
        'win_b64',
        'intel_a',
        'out',
        'dist',
        'toolsdata',
        'objects',
        'build',
    ]);
    const preferred_pattern =
        /^(Imakefile(\.mk)?|IdentityCard\.h|Identity\.card|.*\.(h|hpp|cpp|c|hxx|cxx|txt|md|xml|idl|dico|mk|cmake|json|bat|ps1|nls|rsc))$/i;
    const binary_pattern =
        /\.(bmp|png|jpg|jpeg|gif|ico|exe|dll|pdb|obj|lib|so|a|zip|7z|rar|pdf|catpart|catproduct)$/i;

    const queue: Array<{ dir: string; depth: number }> = [{ dir: root_dir, depth: 0 }];
    let fallback: string | undefined;

    while (queue.length > 0) {
        const current = queue.shift();
        if (!current) {
            break;
        }

        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current.dir, { withFileTypes: true });
        } catch {
            continue;
        }

        const files: string[] = [];
        for (const entry of entries) {
            const full_path = path.join(current.dir, entry.name);
            if (!is_plain_file_(entry, full_path)) {
                continue;
            }
            if (binary_pattern.test(entry.name)) {
                continue;
            }
            files.push(full_path);
        }

        const preferred = files.find((file_path) => preferred_pattern.test(path.basename(file_path)));
        if (preferred) {
            return preferred;
        }
        if (!fallback && files.length > 0) {
            fallback = files[0];
        }

        if (current.depth >= max_depth) {
            continue;
        }

        for (const entry of entries) {
            const name_lower = entry.name.toLowerCase();
            if (skip_dirs.has(name_lower)) {
                continue;
            }

            const full_path = path.join(current.dir, entry.name);
            if (!is_plain_directory_(entry, full_path)) {
                continue;
            }

            queue.push({
                dir: full_path,
                depth: current.depth + 1,
            });
        }
    }

    return fallback;
}

/**
 * Dirent 是否为普通文件（Windows 下必要时回退到 stat）
 */
function is_plain_file_(entry: fs.Dirent, full_path: string): boolean {
    try {
        if (entry.isFile()) {
            return true;
        }
    } catch {
        // fall through
    }
    try {
        return fs.statSync(full_path).isFile();
    } catch {
        return false;
    }
}

/**
 * Dirent 是否为普通目录（Windows 下必要时回退到 stat）
 */
function is_plain_directory_(entry: fs.Dirent, full_path: string): boolean {
    try {
        if (entry.isDirectory()) {
            return true;
        }
    } catch {
        // fall through
    }
    try {
        return fs.statSync(full_path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 判断条目是否为目录软链接/联接（含 Windows mklink /J 目录联接与 /D 符号链接）
 */
function is_directory_symlink_(full_path: string, entry: fs.Dirent): boolean {
    let is_link = entry.isSymbolicLink();
    if (!is_link) {
        try {
            is_link = fs.lstatSync(full_path).isSymbolicLink();
        } catch {
            return false;
        }
    }
    if (!is_link) {
        return false;
    }

    try {
        return fs.statSync(full_path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 检查名称是否匹配逗号分隔规则中的任一项
 */
function matches_any_pattern_(name: string, rules_text: string): boolean {
    const trimmed_rules = rules_text.trim();
    if (!trimmed_rules) {
        return false;
    }

    for (const pattern of trimmed_rules.split(',')) {
        if (matches_single_pattern_(name, pattern.trim())) {
            return true;
        }
    }

    return false;
}

/**
 * 检查名称是否匹配单条通配规则
 */
function matches_single_pattern_(name: string, pattern: string): boolean {
    if (!pattern) {
        return false;
    }

    if (pattern.startsWith('*')) {
        let suffix = pattern.substring(1);
        if (suffix.startsWith('.')) {
            suffix = suffix.substring(1);
        }
        return name.toLowerCase().endsWith(suffix.toLowerCase());
    }

    if (pattern.endsWith('*')) {
        let prefix = pattern.substring(0, pattern.length - 1);
        if (prefix.endsWith('.')) {
            prefix = prefix.substring(0, prefix.length - 1);
        }
        return name.toLowerCase().startsWith(prefix.toLowerCase());
    }

    if (pattern.includes('*')) {
        return wildcard_match_(name, pattern);
    }

    return name.toLowerCase() === pattern.toLowerCase();
}

/**
 * 简单通配符匹配（* 表示任意字符）
 */
function wildcard_match_(text: string, pattern: string): boolean {
    const regex = new RegExp(
        '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
        'i'
    );
    return regex.test(text);
}

/**
 * 子项是否为可进入的目录（含目录联接、指向目录的符号链接、网络重解析点）
 */
function is_child_directory_(full_path: string, entry: fs.Dirent): boolean {
    try {
        if (entry.isDirectory()) {
            return true;
        }
    } catch {
        // 继续用 stat 判断
    }

    try {
        if (!entry.isSymbolicLink() && entry.isFile()) {
            return false;
        }
    } catch {
        // 继续用 stat 判断
    }

    try {
        return fs.statSync(full_path).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 查找文件夹。recurse_subfolders 为 false 时只处理源目录的直接子级。
 */
function find_folders_(
    root_path: string,
    base_path: string,
    filter_text: string,
    ban_words_text: string,
    results: string[],
    recurse_subfolders: boolean
): void {
    let directories: string[];
    try {
        const entries = fs.readdirSync(root_path, { withFileTypes: true });
        directories = [];
        for (const entry of entries) {
            const full_path = path.join(root_path, entry.name);
            // 网络共享和 mklink /J 上 Dirent.isDirectory() 常为 false，需 stat 跟随
            if (is_child_directory_(full_path, entry)) {
                directories.push(full_path);
            }
        }
    } catch {
        return;
    }

    for (const dir of directories) {
        const folder_name = path.basename(dir);

        if (EXCLUDED_FOLDER_NAMES.has(folder_name.toLowerCase())) {
            continue;
        }

        if (matches_buildlink_ban_words(folder_name, ban_words_text)) {
            continue;
        }

        if (dir.toLowerCase().includes(`${path.sep}toolsdata${path.sep}`)) {
            continue;
        }

        if (matches_buildlink_filter(folder_name, filter_text)) {
            let relative_path = path.relative(base_path, dir);
            if (!relative_path.startsWith('.\\') && !relative_path.startsWith('./')) {
                relative_path = `.\\${relative_path}`;
            }
            results.push(relative_path);
        }

        if (recurse_subfolders) {
            find_folders_(dir, base_path, filter_text, ban_words_text, results, true);
        }
    }
}

function ensure_trailing_separator_(dir_path: string): string {
    if (dir_path.endsWith(path.sep)) {
        return dir_path;
    }
    return dir_path + path.sep;
}

/**
 * 为创建目录联接准备 Target 路径（绝不递归删除任何目录内容）
 * - 不存在：可直接 mklink
 * - 已是指向同一源的联接/符号链接：跳过
 * - 已是指向其他源的联接/符号链接：只删除联接点本身后再重建
 * - 真实文件/目录占用：拒绝，需用户手动处理
 */
function prepare_target_for_junction_(
    target_link_path: string,
    source_path: string
): { status: 'ready' | 'skip' } | { status: 'error'; message: string } {
    const normalized_target = format_mklink_path_(target_link_path);
    const normalized_source = format_mklink_path_(source_path);

    let lstat: fs.Stats;
    try {
        lstat = fs.lstatSync(normalized_target);
    } catch {
        return { status: 'ready' };
    }

    if (lstat.isSymbolicLink()) {
        // 仅比对链接自身记录的目标路径，不对目标中的符号链接做最终路径解析
        const current_target = read_buildlink_target(normalized_target) ?? '';

        if (
            current_target &&
            current_target.toLowerCase() === normalized_source.toLowerCase()
        ) {
            return { status: 'skip' };
        }

        if (!remove_reparse_point_only_(normalized_target)) {
            return {
                status: 'error',
                message: t(
                    'Failed to remove existing junction/symlink at Target (link only): {0}',
                    normalized_target
                ),
            };
        }
        return { status: 'ready' };
    }

    return {
        status: 'error',
        message: t(
            'Target path already exists and is not a junction/symlink (refusing to delete): {0}',
            normalized_target
        ),
    };
}

/**
 * 只删除 Windows 目录联接 / 符号链接本身，绝不递归进入源目录
 * @return 是否删除成功（或不存在）
 */
function remove_reparse_point_only_(link_path: string): boolean {
    try {
        const lstat = fs.lstatSync(link_path);
        if (!lstat.isSymbolicLink()) {
            return false;
        }
    } catch {
        return true;
    }

    try {
        fs.rmdirSync(link_path);
        return true;
    } catch {
        // fall through
    }
    try {
        fs.unlinkSync(link_path);
        return true;
    } catch {
        // fall through
    }
    try {
        // 注意：绝不能加 /s，否则可能清空联接目标
        execSync(`cmd /d /s /c "rmdir ${quote_cmd_string(link_path)}"`, {
            windowsHide: true,
            encoding: 'buffer',
            shell: process.env.ComSpec,
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * 规范化 mklink 使用的绝对路径（反斜杠、去除末尾分隔符；保留驱动器根目录反斜杠）
 */
function format_mklink_path_(dir_path: string): string {
    const normalized = path.win32.normalize(path.win32.resolve(dir_path.trim()));
    if (/^[a-zA-Z]:\\$/.test(normalized)) {
        return normalized;
    }
    return normalized.replace(/[\\/]+$/, '');
}

/**
 * 去除 Windows 扩展路径或 NT 对象前缀（\\?\、\??\、\\?\UNC\、\??\UNC\）
 */
function strip_win32_device_prefix_(raw_path: string): string {
    if (/^(?:\\\\\?|\\\?\?)[\\/]UNC[\\/]/i.test(raw_path)) {
        return '\\\\' + raw_path.replace(/^(?:\\\\\?|\\\?\?)[\\/]UNC[\\/]/i, '');
    }
    if (/^(?:\\\\\?|\\\?\?)[\\/][a-zA-Z]:(?:[\\/]|$)/.test(raw_path)) {
        return raw_path.replace(/^(?:\\\\\?|\\\?\?)[\\/]/i, '');
    }
    return raw_path;
}

interface LocalSymlinkMapping {
    local_link_path: string;
    unc_target: string;
    unc_target_lower: string;
}

function is_reparse_link_(full_path: string, entry?: fs.Dirent): boolean {
    if (entry) {
        try {
            if (entry.isSymbolicLink()) {
                return true;
            }
            if (entry.isFile() || entry.isDirectory()) {
                return false;
            }
        } catch {
            // fall through to lstatSync
        }
    }
    try {
        return fs.lstatSync(full_path).isSymbolicLink();
    } catch {
        return false;
    }
}

function try_read_unc_symlink_mapping_(
    candidate_path: string,
    entry?: fs.Dirent
): LocalSymlinkMapping | undefined {
    if (!is_reparse_link_(candidate_path, entry)) {
        return undefined;
    }
    const target = read_buildlink_target(candidate_path);
    if (!target || !target.startsWith('\\\\')) {
        return undefined;
    }
    return {
        local_link_path: format_mklink_path_(candidate_path),
        unc_target: target,
        unc_target_lower: target.toLowerCase(),
    };
}

function collect_ancestor_symlink_candidates_(hint_paths: string[]): LocalSymlinkMapping[] {
    const seen = new Set<string>();
    const mappings: LocalSymlinkMapping[] = [];

    for (const raw_hint of hint_paths) {
        const trimmed = raw_hint.trim();
        if (!trimmed) {
            continue;
        }
        let current = format_mklink_path_(strip_win32_device_prefix_(trimmed));
        if (current.startsWith('\\\\')) {
            continue;
        }

        while (current) {
            const parent = format_mklink_path_(path.win32.dirname(current));
            if (parent.toLowerCase() === current.toLowerCase()) {
                break;
            }
            const key = current.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                const mapping = try_read_unc_symlink_mapping_(current);
                if (mapping) {
                    mappings.push(mapping);
                }
            }
            current = parent;
        }
    }

    return mappings;
}

function collect_parent_dir_symlink_candidates_(hint_paths: string[]): LocalSymlinkMapping[] {
    const parent_dirs = new Map<string, string>();
    for (const raw_hint of hint_paths) {
        const trimmed = raw_hint.trim();
        if (!trimmed) {
            continue;
        }
        let current = format_mklink_path_(strip_win32_device_prefix_(trimmed));
        if (current.startsWith('\\\\')) {
            continue;
        }

        while (true) {
            const parent = format_mklink_path_(path.win32.dirname(current));
            if (parent.toLowerCase() === current.toLowerCase()) {
                const key = current.toLowerCase();
                if (!parent_dirs.has(key)) {
                    parent_dirs.set(key, current);
                }
                break;
            }
            const parent_key = parent.toLowerCase();
            if (!parent_dirs.has(parent_key)) {
                parent_dirs.set(parent_key, parent);
            }
            current = parent;
        }
    }

    const seen_links = new Set<string>();
    const mappings: LocalSymlinkMapping[] = [];

    for (const dir of parent_dirs.values()) {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const child_path = path.win32.join(dir, entry.name);
            const key = child_path.toLowerCase();
            if (seen_links.has(key)) {
                continue;
            }
            seen_links.add(key);

            const mapping = try_read_unc_symlink_mapping_(child_path, entry);
            if (mapping) {
                mappings.push(mapping);
            }
        }
    }

    return mappings;
}

function find_best_symlink_remap_(
    normalized_picked: string,
    normalized_lower: string,
    candidates: LocalSymlinkMapping[]
): string | undefined {
    const ordered = [...candidates].sort(
        (a, b) => b.unc_target_lower.length - a.unc_target_lower.length
    );

    for (const candidate of ordered) {
        let suffix = '';
        if (normalized_lower === candidate.unc_target_lower) {
            suffix = '';
        } else if (normalized_lower.startsWith(`${candidate.unc_target_lower}\\`)) {
            suffix = normalized_picked.substring(candidate.unc_target.length + 1);
        } else {
            continue;
        }

        const remapped = suffix
            ? format_mklink_path_(path.win32.join(candidate.local_link_path, suffix))
            : candidate.local_link_path;
        try {
            if (fs.existsSync(remapped)) {
                return remapped;
            }
        } catch {
            // 忽略不可访问候选
        }
    }

    return undefined;
}

function run_mklink_(target_link_path: string, source_full_path: string): MklinkRunResult {
    const target = quote_cmd_string(format_mklink_path_(target_link_path));
    const source = quote_cmd_string(format_mklink_path_(source_full_path));
    const command = `mklink /J ${target} ${source}`;

    try {
        const stdout = execSync(command, {
            windowsHide: true,
            encoding: 'buffer',
            shell: process.env.ComSpec,
        });
        const output = decode_windows_cmd_output_(stdout);
        return {
            exit_code: 0,
            output,
            privilege_denied: false,
        };
    } catch (error) {
        const exec_error = error as NodeJS.ErrnoException & {
            stdout?: Buffer;
            stderr?: Buffer;
            status?: number | null;
        };
        const output =
            decode_windows_cmd_output_(exec_error.stderr) ||
            decode_windows_cmd_output_(exec_error.stdout) ||
            exec_error.message ||
            t('mklink failed');

        return {
            exit_code: typeof exec_error.status === 'number' ? exec_error.status : 1,
            output,
            privilege_denied: is_mklink_privilege_error_(output),
        };
    }
}

function decode_windows_cmd_output_(buffer?: Buffer | string): string {
    if (!buffer) {
        return '';
    }
    if (typeof buffer === 'string') {
        return buffer.trim();
    }
    try {
        return new TextDecoder('gb18030').decode(buffer).trim();
    } catch {
        return buffer.toString('utf8').trim();
    }
}

function is_mklink_privilege_error_(text: string): boolean {
    const lower = text.toLowerCase();
    return MKLINK_PRIVILEGE_HINTS.some((hint) => lower.includes(hint.toLowerCase()));
}
