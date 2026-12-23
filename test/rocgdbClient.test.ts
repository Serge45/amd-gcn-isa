import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildExecCommand,
  buildLdsReadCommand,
  buildPerLanePythonCommand,
  buildSrdReadCommand,
  expandRegisterExpression,
  hasVectorRegister,
  parseArchitectureOutput,
  parseGdbExamineBytes,
  parsePerLaneJsonOutput,
  parseSrdOutput,
} from '../src/rocgdbClient';

describe('rocgdbClient', () => {
  it('expands register pairs, standalone registers, and .s aliases without mangling hex literals', () => {
    const expandedPair = expandRegisterExpression('s[0:1] + 0x40');
    assert.equal(
      expandedPair,
      '(((unsigned long long)(unsigned int)$s0) | (((unsigned long long)(unsigned int)$s1) << 32)) + 0x40'
    );
    assert.equal(hasVectorRegister(expandedPair), false);

    const aliases = new Map<string, string>([
      ['base_ptr', 's[4:5]'],
      ['lane_off', 'v2'],
    ]);
    const expandedAlias = expandRegisterExpression('base_ptr + lane_off * 4', aliases);
    assert.equal(
      expandedAlias,
      '(((unsigned long long)(unsigned int)$s4) | (((unsigned long long)(unsigned int)$s5) << 32)) + $v2 * 4'
    );
    assert.equal(hasVectorRegister(expandedAlias), true);

    // Already prefixed and hex literal should stay untouched
    assert.equal(expandRegisterExpression('$s0 + 0x1a2'), '$s0 + 0x1a2');
  });

  it('prefixes -exec only for cppdbg sessions', () => {
    assert.equal(buildExecCommand('cppdbg', 'x/16xb local#0x0'), '-exec x/16xb local#0x0');
    assert.equal(buildExecCommand('cppdbg', '-exec x/16xb local#0x0'), '-exec x/16xb local#0x0');
    assert.equal(buildExecCommand('gdb', 'x/16xb local#0x0'), 'x/16xb local#0x0');
  });

  it('builds LDS/SRD commands and parses real rocgdb x/xb and SRD output', () => {
    assert.equal(buildLdsReadCommand(0x20, 64), 'x/64xb local#0x20');
    assert.ok(buildSrdReadCommand(4).includes('$s4'));

    const sampleLds = [
      'local#0x0:\t0x00\t0x00\t0x00\t0x11\t0x01\t0x00\t0x00\t0x11',
      'local#0x8:\t0x02\t0x00\t0x00\t0x11\t0x03\t0x00\t0x00\t0x11',
    ].join('\n');
    const bytes = parseGdbExamineBytes(sampleLds);
    assert.equal(bytes.length, 16);
    assert.equal(bytes[3], 0x11);
    assert.equal(bytes[4], 0x01);
    assert.equal(bytes[12], 0x03);

    const srd = parseSrdOutput('AMDGPU_SRD:e5800000,00107ffb,00000400,00020000\n');
    assert.deepEqual(srd, [0xe5800000, 0x00107ffb, 0x00000400, 0x00020000]);

    assert.equal(
      parseArchitectureOutput('The target architecture is set to "amdgcn:gfx90a".'),
      'amdgcn:gfx90a'
    );
    assert.equal(
      parseArchitectureOutput('The target architecture is set to "amdgcn:gfx1201".'),
      'amdgcn:gfx1201'
    );
    assert.equal(parseArchitectureOutput('No architecture'), undefined);
  });

  it('builds single-line base64 Python per-lane query and parses JSON output', () => {
    const cmd = buildPerLanePythonCommand('s[0:1] + v2 * 4', 8);
    assert.ok(cmd.startsWith('python import base64; exec(base64.b64decode("'));
    assert.ok(!cmd.includes('\n'));

    const sample =
      'AMDGPU_MEM_JSON:{"exec":"0xffffffffffffffff","wave":2,"lanes":[{"l":0,"a":true,"addr":"0x1000","hex":"0000002201000022"},{"l":1,"a":false,"addr":"","hex":""}]}';
    const parsed = parsePerLaneJsonOutput(sample);
    assert.equal(parsed.execMask, '0xffffffffffffffff');
    assert.equal(parsed.waveSize, 2);
    assert.equal(parsed.lanes[0].active, true);
    assert.equal(parsed.lanes[0].address, '0x1000');
    assert.equal(parsed.lanes[0].bytes[3], 0x22);
    assert.equal(parsed.lanes[1].active, false);
  });
});
