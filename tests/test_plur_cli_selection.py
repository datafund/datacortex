"""Installed CLI selection must not trigger package acquisition or leak inputs."""
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

import plur_cli

LIB = (Path(__file__).resolve().parents[1] / "lib")


@pytest.fixture
def executable(tmp_path, monkeypatch):
    binary = tmp_path / 'qualified plur'
    binary.write_text('#!' + sys.executable + '\nimport json,sys\nprint(json.dumps({"directives":"memory", "count":1, "argv":sys.argv[1:]}))\n')
    binary.chmod(0o700)
    monkeypatch.setenv('DATACORE_PLUR_CLI', str(binary))
    return binary


def test_installed_cli_preserves_literal_arguments(executable):
    args = ('inject', 'a; $(unexpected) `command` \u2603', '--json')
    result = plur_cli.run(*args, capture_output=True, text=True, timeout=3)
    assert result.returncode == 0
    assert json.loads(result.stdout)['argv'] == list(args)


@pytest.mark.parametrize('override', ['', 'relative', '/missing/datacore-plur', '/tmp/../missing'])
def test_invalid_override_cannot_fall_back_to_path(tmp_path, monkeypatch, override):
    binary = tmp_path / 'plur'
    binary.write_text('#!/bin/sh\nexit 0\n')
    binary.chmod(0o700)
    monkeypatch.setenv('PATH', str(tmp_path))
    monkeypatch.setenv('DATACORE_PLUR_CLI', override)
    with pytest.raises((OSError, ValueError)):
        plur_cli.command('inject')


def test_path_resolution_uses_installed_bin_link(executable, tmp_path, monkeypatch):
    link = tmp_path / 'plur'
    link.symlink_to(executable)
    monkeypatch.delenv('DATACORE_PLUR_CLI')
    monkeypatch.setenv('PATH', str(tmp_path))
    assert plur_cli.command('--version') == [str(link), '--version']


def test_active_memory_uses_selected_cli(executable):
    import active_memory
    assert active_memory.plur_inject('synthetic task') == ('memory', 1)


def test_cli_failure_diagnostics_do_not_copy_private_stderr(executable, monkeypatch):
    import active_memory
    executable.write_text('#!' + sys.executable + '\nimport sys\nprint("synthetic-private-secret", file=sys.stderr)\nsys.exit(7)\n')
    logs = []
    monkeypatch.setattr(active_memory, '_debug', logs.append)
    assert active_memory.plur_inject('synthetic-private-task') is None
    assert any('7' in line for line in logs)
    assert 'synthetic-private' not in '\n'.join(logs)



def test_harness_termination_stops_foreground_descendants(tmp_path, monkeypatch):
    import signal
    import time
    marker = tmp_path / 'late-write'
    ready = tmp_path / 'ready'
    child = ('import pathlib,time; pathlib.Path(' + repr(str(ready)) + ').touch(); '
             'time.sleep(2); pathlib.Path(' + repr(str(marker)) + ').write_text("late")')
    binary = tmp_path / 'plur'
    binary.write_text('#!' + sys.executable + '\nimport subprocess,sys,time\n'
                      'subprocess.Popen([sys.executable,"-c",' + repr(child) + '])\ntime.sleep(30)\n')
    binary.chmod(0o700)
    monkeypatch.setenv('DATACORE_PLUR_CLI', str(binary))
    wrapper = subprocess.Popen([sys.executable, str(LIB / 'plur_cli.py'), '--timeout', '20', 'inject'],
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        deadline = time.monotonic() + 3
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert ready.exists()
        wrapper.send_signal(signal.SIGTERM)
        wrapper.communicate(timeout=3)
        assert wrapper.returncode == 128 + signal.SIGTERM
        time.sleep(2.1)
        assert not marker.exists()
    finally:
        if wrapper.poll() is None:
            wrapper.kill()
            wrapper.wait()
