import * as assert from 'assert';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    collect_buildlink_symlink_probes,
    fetch_buildlink_folders,
    generate_buildlink_symlinks,
    read_buildlink_target,
    remap_unc_path_to_local_symlink,
} from '../tools/buildlink_service';

function create_symlink_dir_(link_path: string, target_path: string): boolean {
    try {
        execSync(`cmd /d /s /c "mklink /D "${link_path}" "${target_path}""`, {
            windowsHide: true,
            stdio: 'pipe',
            shell: process.env.ComSpec,
        });
        return true;
    } catch {
        return false;
    }
}

function create_junction_dir_(link_path: string, target_path: string): void {
    execSync(`cmd /d /s /c "mklink /J "${link_path}" "${target_path}""`, {
        windowsHide: true,
        stdio: 'pipe',
        shell: process.env.ComSpec,
    });
}

function remove_link_safe_(link_path: string): void {
    try {
        if (fs.lstatSync(link_path).isSymbolicLink()) {
            fs.rmdirSync(link_path);
        }
    } catch {
        // ignore missing or already removed link
    }
}

suite('Buildlink Symlink Preservation Test Suite', () => {
    const temp_dirs: string[] = [];
    const created_links: string[] = [];

    function make_temp_dir_(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        temp_dirs.push(dir);
        return dir;
    }

    function track_link_(link_path: string): string {
        created_links.push(link_path);
        return link_path;
    }

    teardown(() => {
        while (created_links.length > 0) {
            const link = created_links.pop();
            if (link) {
                remove_link_safe_(link);
            }
        }
        while (temp_dirs.length > 0) {
            const dir = temp_dirs.pop();
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    test('fetch includes directory junctions such as network reparse folders', function () {
        if (process.platform !== 'win32') {
            this.skip();
        }

        const root = make_temp_dir_('caa-buildlink-fetch-');
        const real_frm = path.join(root, 'Real', 'NetMod.Frm');
        fs.mkdirSync(real_frm, { recursive: true });
        const source_root = path.join(root, 'Source');
        fs.mkdirSync(source_root);
        const junction = track_link_(path.join(source_root, 'NetMod.Frm'));
        create_junction_dir_(junction, real_frm);

        const fetched = fetch_buildlink_folders(source_root, '*.Frm');
        assert.deepStrictEqual(fetched, ['.\\NetMod.Frm']);
    });

    test('preserves local symlink/junction prefix without final-path resolution', function () {
        if (process.platform !== 'win32') {
            this.skip();
        }

        const root = make_temp_dir_('caa-buildlink-local-');
        const real_frm = path.join(root, 'RealSrc', 'workspace', '02xyc', 'XYCCore', 'XYCCoreToolkitFrm');
        fs.mkdirSync(real_frm, { recursive: true });
        fs.writeFileSync(path.join(real_frm, 'Imakefile.mk'), 'BUILT_OBJECT_TYPE=NONE\r\n');

        const target_root = path.join(root, 'Target');
        fs.mkdirSync(target_root, { recursive: true });

        const disk_link = track_link_(path.join(root, 'disk'));
        create_junction_dir_(disk_link, path.join(root, 'RealSrc'));

        const source_root = path.join(disk_link, 'workspace', '02xyc', 'XYCCore');
        const expected_source = path.join(source_root, 'XYCCoreToolkitFrm');
        const created_link = track_link_(path.join(target_root, 'XYCCoreToolkitFrm'));

        const fetched = fetch_buildlink_folders(source_root, '*.Frm');
        assert.deepStrictEqual(fetched, ['.\\XYCCoreToolkitFrm']);

        const gen1 = generate_buildlink_symlinks(source_root, target_root, fetched);
        assert.strictEqual(gen1.success_count, 1);
        assert.strictEqual(gen1.fail_count, 0);

        const stored_target = read_buildlink_target(created_link);
        assert.ok(stored_target, 'Expected created junction to have a readable target');
        assert.strictEqual(stored_target.toLowerCase(), expected_source.toLowerCase());

        // Re-running should recognize the matching local link target and skip recreating it
        const birth_before = fs.lstatSync(created_link).birthtimeMs;
        const wait_until = Date.now() + 25;
        while (Date.now() < wait_until) {
            // brief spin so recreation would produce a newer timestamp
        }
        const gen2 = generate_buildlink_symlinks(source_root, target_root, fetched);
        assert.strictEqual(gen2.success_count, 1);
        assert.strictEqual(gen2.fail_count, 0);
        assert.strictEqual(fs.lstatSync(created_link).birthtimeMs, birth_before);

        // Probe collection must keep the local disk\... path rather than realpathSync's RealSrc\...
        const probes = collect_buildlink_symlink_probes(target_root);
        assert.strictEqual(probes.length, 1);
        assert.strictEqual(probes[0].source_path.toLowerCase(), expected_source.toLowerCase());
        assert.strictEqual(
            probes[0].probe_path.toLowerCase(),
            path.join(expected_source, 'Imakefile.mk').toLowerCase()
        );

        // Replacing an existing link pointing to the resolved real path restores the local disk\... path
        remove_link_safe_(created_link);
        create_junction_dir_(created_link, real_frm);
        assert.strictEqual(
            read_buildlink_target(created_link)?.toLowerCase(),
            real_frm.toLowerCase()
        );

        const gen3 = generate_buildlink_symlinks(source_root, target_root, fetched);
        assert.strictEqual(gen3.success_count, 1);
        assert.strictEqual(gen3.fail_count, 0);
        assert.strictEqual(
            read_buildlink_target(created_link)?.toLowerCase(),
            expected_source.toLowerCase()
        );
    });

    test('preserves local symlink over UNC and remaps dereferenced UNC paths', function () {
        if (process.platform !== 'win32') {
            this.skip();
        }

        const root = make_temp_dir_('caa-buildlink-unc-');
        const real_src = path.join(root, 'RealSrc');
        const real_frm = path.join(real_src, 'workspace', '02xyc', 'XYCCore', 'XYCCoreToolkitFrm');
        fs.mkdirSync(real_frm, { recursive: true });
        fs.writeFileSync(path.join(real_frm, 'Imakefile.mk'), 'BUILT_OBJECT_TYPE=NONE\r\n');

        const target_root = path.join(root, 'Target');
        fs.mkdirSync(target_root, { recursive: true });

        const drive_match = /^([a-zA-Z]):\\(.*)$/.exec(real_src);
        if (!drive_match) {
            this.skip();
            return;
        }
        const unc_root = `\\\\127.0.0.1\\${drive_match[1]}$\\${drive_match[2]}`;
        if (!fs.existsSync(unc_root)) {
            this.skip();
            return;
        }

        const disk_link = track_link_(path.join(root, 'disk'));
        if (!create_symlink_dir_(disk_link, unc_root)) {
            this.skip();
            return;
        }

        assert.strictEqual(read_buildlink_target(disk_link)?.toLowerCase(), unc_root.toLowerCase());

        const source_root = path.join(disk_link, 'workspace', '02xyc', 'XYCCore');
        const expected_source = path.join(source_root, 'XYCCoreToolkitFrm');
        const unc_workspace = path.join(unc_root, 'workspace', '02xyc', 'XYCCore');
        const unc_frm = path.join(unc_workspace, 'XYCCoreToolkitFrm');
        const created_link = track_link_(path.join(target_root, 'XYCCoreToolkitFrm'));

        // Creating junction through disk_link must store local disk\... path, not UNC
        const gen1 = generate_buildlink_symlinks(source_root, target_root, ['.\\XYCCoreToolkitFrm']);
        assert.strictEqual(gen1.success_count, 1);
        assert.strictEqual(gen1.fail_count, 0);

        const stored_target = read_buildlink_target(created_link);
        assert.ok(stored_target);
        assert.strictEqual(stored_target.toLowerCase(), expected_source.toLowerCase());
        assert.ok(!stored_target.startsWith('\\\\'));

        // Probes must also keep local disk\... path, not UNC
        const probes = collect_buildlink_symlink_probes(target_root);
        assert.strictEqual(probes.length, 1);
        assert.strictEqual(probes[0].source_path.toLowerCase(), expected_source.toLowerCase());
        assert.strictEqual(
            probes[0].probe_path.toLowerCase(),
            path.join(expected_source, 'Imakefile.mk').toLowerCase()
        );
        assert.ok(!probes[0].probe_path.startsWith('\\\\'));

        // Replacing an existing UNC SYMLINKD must retarget to local disk\...
        remove_link_safe_(created_link);
        assert.ok(create_symlink_dir_(created_link, unc_frm));
        assert.strictEqual(read_buildlink_target(created_link)?.toLowerCase(), unc_frm.toLowerCase());

        const gen2 = generate_buildlink_symlinks(source_root, target_root, ['.\\XYCCoreToolkitFrm']);
        assert.strictEqual(gen2.success_count, 1);
        assert.strictEqual(gen2.fail_count, 0);
        assert.strictEqual(
            read_buildlink_target(created_link)?.toLowerCase(),
            expected_source.toLowerCase()
        );

        // UNC dialog path remapping via ancestor hint and parent-dir sibling hint
        assert.strictEqual(
            remap_unc_path_to_local_symlink(unc_workspace, [source_root]).toLowerCase(),
            source_root.toLowerCase()
        );
        assert.strictEqual(
            remap_unc_path_to_local_symlink(unc_workspace, [target_root]).toLowerCase(),
            source_root.toLowerCase()
        );
        assert.strictEqual(
            remap_unc_path_to_local_symlink(unc_root, [target_root]).toLowerCase(),
            disk_link.toLowerCase()
        );
        assert.strictEqual(remap_unc_path_to_local_symlink(source_root, [target_root]), source_root);
        const non_matching_unc = `${unc_root}2\\workspace`;
        assert.strictEqual(
            remap_unc_path_to_local_symlink(non_matching_unc, [source_root, target_root]),
            non_matching_unc
        );
    });
});
