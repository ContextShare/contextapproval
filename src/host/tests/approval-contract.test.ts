import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvalComponent } from '../src/lib/approval/component';
import { humanSchema, uncertainty } from '../src/lib/approval/contract';

const score = (...values: (number | undefined | null)[]) => uncertainty(values.map((confidence, i) => ({
  id: String(i), label:'Example', advantage:'Simple', drawback:'Slower', confidence,
})));

describe('Approval pilot contract', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('accepts only a bounded, versioned personal policy without a client-selected owner', () => {
    const change={action:'set_auto_approval',enabled:true,threshold:0.5,version:0};
    for (const threshold of [.001,.2,.501,1]) expect(humanSchema.safeParse({...change,threshold}).success).toBe(true);
    for (const patch of [
      {owner_id:'another'},{enabled:'true'},{version:-1},{version:.5},{version:undefined},{threshold:'0.5'},
      {threshold:NaN},{threshold:0},{threshold:1.01},{threshold:-1},{threshold:.0999},{threshold:undefined},
    ]) expect(humanSchema.safeParse({...change,...patch}).success).toBe(false);
  });

  it('rejects PCP credentials in questions and previews, including inside Markdown emphasis', async () => {
    const {readBody} = await import('../src/lib/approval/http');
    const read = (value: object) => readBody(new Request('https://pcp.test/api/v1/approvals', {
      method:'POST', body:JSON.stringify(value),
    }));
    for (const prefix of ['pcpb_', 'pcpc_', 'pcpi_', 'pcpm_', 'pcps_', 'pcp_cgpt_']) {
      const secret = prefix + 'a'.repeat(64);
      await expect(read({question:{context:secret}})).rejects.toMatchObject({status:400,code:'INVALID_REQUEST'});
      await expect(read({reason:'Review _' + secret + '_'})).rejects.toMatchObject({status:400,code:'INVALID_REQUEST'});
      await expect(read({previews:[{html:'<p>_' + secret + '_</p>'}]}))
        .rejects.toMatchObject({status:400,code:'INVALID_PREVIEW'});
      expect(await read({text:prefix})).toEqual({text:prefix});
    }
  });

  it('describes local fallback on a disconnected or incompatible installation', () => {
    vi.stubEnv('PCP_APPROVAL_ENABLED','true');
    expect(approvalComponent('0.4.31')).toMatchObject({enabled:true,contract:'decision.wait.v1'});
    for (const version of ['0.4.30','0.5.0','unknown']) {
      expect(approvalComponent(version)).toMatchObject({enabled:false,fallback:'local'});
    }
    vi.stubEnv('PCP_APPROVAL_ENABLED','false');
    expect(approvalComponent('0.4.31').enabled).toBe(false);
  });

  it('normalizes scores across choices with bounded rounding tolerance', () => {
    expect(score(1,0)).toBe(0);
    expect(score(0.5,0.5)).toBe(1);
    expect(score(0.333,0.333,0.333)).toBeCloseTo(1);
    expect(score(0.95,0.05)).toBeCloseTo(0.286397,5);
    expect(score(0.55,0.45)).toBeCloseTo(0.992774,5);
  });

  it('never invents a score from an invalid distribution', () => {
    for (const values of [[1], [0,0], [-0.1,1.1], [0.4,0.4], [NaN,1],
      [Infinity,0], [undefined,1], [null,1], [1.0001,0]]) {
      expect(score(...values)).toBeNull();
    }
  });
});
