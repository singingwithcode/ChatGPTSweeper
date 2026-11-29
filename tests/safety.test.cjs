'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/safety.js');

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const POLICY = { minAgeDays: 30, cutoffAt: '2026-10-29T00:00:00.000Z' };
const ordinary = (extra = {}) => ({ id: A, gizmo_id: null, conversation_template_id: null, pinned_time: null, is_starred: false, update_time: '2020-01-01T00:00:00.000Z', ...extra });
const result = (list = ordinary(), detail = ordinary(), index = new Set()) => S.classifyConversation(list, detail, index, POLICY);

describe('inventory classification for a complete review', () => {
  test('lists a rule match without claiming a fresh independent detail check', () => {
    const row = Object.freeze(ordinary());
    const classification = S.classifyInventoryConversation(row, new Set(), POLICY);
    assert.equal(classification.classification, 'eligible');
    assert.match(classification.reason, /loaded chat list/);
    assert.match(classification.reason, /checked before deletion/);
    assert.equal(classification.pinned, false);
  });

  test('missing required list evidence stays unverified instead of receiving safe defaults', () => {
    for (const fields of [['pinned_time', 'is_starred'], ['gizmo_id', 'conversation_template_id'], ['update_time']]) {
      const row = ordinary();
      for (const field of fields) delete row[field];
      assert.equal(S.classifyInventoryConversation(row, new Set(), POLICY).classification, 'unverified');
      for (const field of fields) assert.equal(Object.hasOwn(row, field), false);
    }
  });

  test('classifies every supported positive exclusion directly from inventory evidence', () => {
    for (const changed of [
      { is_starred: true }, { project_id: 'g-p-example' },
      { update_time: '2026-11-01T00:00:00.000Z' }, { is_visible: false }, { is_archived: true }
    ]) assert.equal(S.classifyInventoryConversation(ordinary(changed), new Set(), POLICY).classification, 'protected');
    assert.equal(S.classifyInventoryConversation(ordinary(), new Set([A]), POLICY).classification, 'protected');
  });

  test('honors explicitly disabled keep rules while retaining the age requirement', () => {
    const policy = { ...POLICY, keepPinned: false, keepProjects: false };
    assert.equal(S.classifyInventoryConversation(ordinary({ is_starred: true, project_id: 'g-p-example' }), new Set([A]), policy).classification, 'eligible');
    assert.equal(S.classifyInventoryConversation(ordinary({ is_starred: true, update_time: '2026-11-01T00:00:00.000Z' }), new Set(), policy).classification, 'protected');
  });

  test('an inventory match never replaces the independent detail checks required for deletion', () => {
    const row = ordinary();
    assert.equal(S.classifyInventoryConversation(row, new Set(), POLICY).classification, 'eligible');
    for (const detail of [ordinary({ is_starred: true }), ordinary({ project_id: 'g-p-example' }), ordinary({ update_time: '2026-11-01T00:00:00.000Z' }), { id: A }, ordinary({ id: B })]) {
      assert.notEqual(S.classifyConversation(row, detail, new Set(), POLICY).classification, 'eligible');
    }
  });
});

describe('conversation classification fails closed', () => {
  test('requires explicit null membership in both independent responses', () => {
    assert.equal(result().classification, 'eligible');
    assert.equal(result({ id: A }, ordinary()).classification, 'unverified');
    assert.equal(result(ordinary(), { id: A }).classification, 'unverified');
    assert.equal(result({ id: A }, { id: A }).classification, 'unverified');
  });

  test('Project index membership overrides missing or contradictory detail metadata', () => {
    assert.equal(result(ordinary(), ordinary(), new Set([A])).classification, 'protected');
    assert.equal(result(ordinary(), null, new Set([A])).classification, 'protected');
  });

  for (const field of ['gizmo_id', 'gizmoId', 'conversation_template_id', 'conversationTemplateId', 'project_id', 'projectId', 'parent_project_id', 'parentProjectId']) {
    test(`keeps ${field} associations from either list or detail`, () => {
      assert.equal(result(ordinary({ [field]: 'g-p-project' }), ordinary()).classification, 'protected');
      assert.equal(result(ordinary(), ordinary({ [field]: 'g-p-project' })).classification, 'protected');
    });
  }

  test('also keeps custom GPT associations outside Projects', () => {
    assert.equal(result(ordinary(), ordinary({ gizmo_id: 'g-custom-gpt' })).classification, 'protected');
  });

  test('nested metadata is checked and cannot be canceled by top-level null', () => {
    assert.equal(result(ordinary(), ordinary({ metadata: { project_id: 'g-p-project' } })).classification, 'protected');
    assert.equal(result(ordinary({ metadata: { gizmo_id: 'g-p-project' } }), ordinary()).classification, 'protected');
    assert.equal(result(ordinary(), ordinary({ metadata: { in_project: true } })).classification, 'protected');
  });

  for (const value of ['', '   ', false, 0, [], undefined]) {
    test(`does not treat malformed membership ${JSON.stringify(value)} as null`, () => {
      assert.equal(result(ordinary(), ordinary({ project_id: value })).classification, 'unverified');
    });
  }

  for (const value of [{}, { id: 'g-p-project' }, ['g-p-project']]) {
    test(`keeps structured association ${JSON.stringify(value)}`, () => {
      assert.equal(result(ordinary(), ordinary({ project: value })).classification, 'protected');
    });
  }

  test('new Project-looking metadata blocks eligibility', () => {
    assert.equal(result(ordinary(), ordinary({ project_membership_v2: { id: 'new-project' } })).classification, 'unverified');
    assert.equal(result(ordinary(), ordinary({ metadata: { project_folder: 'unknown' } })).classification, 'unverified');
  });

  test('affirmative membership flags protect conversations', () => {
    for (const flag of ['is_project', 'is_project_conversation', 'in_project']) {
      assert.equal(result(ordinary(), ordinary({ [flag]: true })).classification, 'protected');
    }
  });

  test('rejects mismatched detail ID and contradictory ID aliases', () => {
    assert.equal(result(ordinary(), ordinary({ id: B })).classification, 'unverified');
    assert.equal(result(ordinary({ conversation_id: B }), ordinary()).classification, 'unverified');
  });

  test('accepts conversation_id when the detail response uses that key', () => {
    const { id, ...detail } = ordinary();
    assert.equal(result(ordinary(), { ...detail, conversation_id: id }).classification, 'eligible');
  });

  test('cannot delete malformed or path-injection IDs', () => {
    for (const id of ['', '../conversations', A + '/anything', A + '?delete=all', null, 13]) {
      assert.throws(() => S.assertChatId(id), /unexpected ID/i);
      assert.equal(result(ordinary({ id }), ordinary()).classification, 'unverified');
    }
  });

  test('hidden conversations are not newly eligible for deletion', () => {
    assert.equal(result(ordinary(), ordinary({ is_visible: false })).classification, 'protected');
    assert.equal(result(ordinary({ is_visible: false }), ordinary()).classification, 'protected');
  });

  test('missing or non-object details remain unverified', () => {
    for (const detail of [null, undefined, [], 'data', 0]) assert.equal(S.classifyConversation(ordinary(), detail, new Set()).classification, 'unverified');
  });

  test('a history conflict prevents eligibility even with clean current metadata', () => {
    assert.equal(result(ordinary({ _historyConflict: true }), ordinary()).classification, 'unverified');
  });

  test('history conflicts cannot erase existing positive Project or pin protection', () => {
    assert.equal(result(ordinary({ _historyConflict: true, gizmo_id: 'g-p-project' }), ordinary()).classification, 'protected');
    assert.equal(result(ordinary({ _historyConflict: true, is_starred: true }), ordinary()).classification, 'protected');
    assert.equal(result(ordinary({ _historyConflict: true }), ordinary(), new Set([A])).classification, 'protected');
  });
});

describe('pinned chats stay protected with the default rules', () => {
  test('a positive pin in either response overrides explicit unpinned fields in the other', () => {
    for (const pinned of [ordinary({ is_starred: true }), ordinary({ pinned_time: '2026-01-01T00:00:00Z' })]) {
      assert.equal(result(pinned, ordinary()).classification, 'protected');
      assert.equal(result(ordinary(), pinned).classification, 'protected');
    }
  });

  test('conflicting pin indicators keep the chat', () => {
    assert.equal(result(ordinary({ is_starred: true, pinned_time: null }), ordinary()).classification, 'protected');
    assert.equal(result(ordinary(), ordinary({ is_starred: false, pinned_time: '2026-01-01T00:00:00Z' })).classification, 'protected');
  });

  test('both responses must explicitly include both unpinned markers', () => {
    for (const key of ['pinned_time', 'is_starred']) {
      const missing = ordinary();
      delete missing[key];
      assert.equal(result(missing, ordinary()).classification, 'unverified');
      assert.equal(result(ordinary(), missing).classification, 'unverified');
    }
    assert.equal(result(ordinary({ is_starred: null }), ordinary({ is_starred: null })).classification, 'eligible');
  });

  test('inherited pin markers cannot count as explicit unpinned evidence', () => {
    const inherited = Object.create({ pinned_time: null, is_starred: false });
    Object.assign(inherited, { id: A, gizmo_id: null, conversation_template_id: null, update_time: '2020-01-01T00:00:00Z' });
    assert.equal(result(inherited, ordinary()).classification, 'unverified');
  });

  test('malformed pin indicators never become eligible through truthiness checks', () => {
    for (const value of ['false', 0, [], {}, undefined]) {
      assert.notEqual(result(ordinary(), ordinary({ is_starred: value })).classification, 'eligible');
    }
    for (const value of ['', false, [], {}, undefined]) {
      assert.notEqual(result(ordinary(), ordinary({ pinned_time: value })).classification, 'eligible');
    }
  });

  test('nested and previously unknown pin metadata prevent deletion', () => {
    assert.equal(result(ordinary(), ordinary({ metadata: { is_starred: true } })).classification, 'protected');
    assert.equal(result(ordinary(), ordinary({ metadata: { pinned_time: '2026-01-01T00:00:00Z' } })).classification, 'protected');
    for (const additional of [{ pin_state_v2: 'pinned' }, { metadata: { pin_state_v2: { active: true } } }]) {
      assert.notEqual(result(ordinary(), ordinary(additional)).classification, 'eligible');
    }
  });

  test('protective aliases preserve pins but cannot substitute for native unpinned evidence', () => {
    for (const key of ['isStarred', 'is_pinned', 'isPinned', 'pinned', 'starred']) {
      assert.equal(result(ordinary(), ordinary({ [key]: true })).classification, 'protected');
    }
    for (const key of ['pinnedTime', 'pinned_at', 'pinnedAt', 'pin_time', 'pinTime']) {
      assert.equal(result(ordinary(), ordinary({ [key]: 1577836800000 })).classification, 'protected');
    }
    const aliasesOnly = ordinary({ is_pinned: false, pinned_at: null });
    delete aliasesOnly.pinned_time;
    delete aliasesOnly.is_starred;
    assert.equal(result(ordinary(), aliasesOnly).classification, 'unverified');
  });

  test('a Project or pin association stays protected even without an age policy', () => {
    assert.equal(S.classifyConversation(ordinary({ gizmo_id: 'g-p-project' }), ordinary(), new Set()).classification, 'protected');
    assert.equal(S.classifyConversation(ordinary(), ordinary({ is_starred: true }), new Set()).classification, 'protected');
  });
});

describe('minimum age is based on verified last activity', () => {
  test('regular chats require a valid deletion-age policy', () => {
    for (const policy of [undefined, null, {}, { minAgeDays: 30 }, { cutoffAt: POLICY.cutoffAt }, { minAgeDays: 0, cutoffAt: POLICY.cutoffAt }, { minAgeDays: '30', cutoffAt: POLICY.cutoffAt }, { minAgeDays: 30, cutoffAt: 'not-a-date' }]) {
      assert.equal(S.classifyConversation(ordinary(), ordinary(), new Set(), policy).classification, 'unverified');
    }
  });

  test('the cutoff is exclusive, protecting exactly 30-day-old and newer activity', () => {
    const cutoff = Date.parse(POLICY.cutoffAt);
    assert.equal(result(ordinary({ update_time: cutoff - 1 }), ordinary({ update_time: cutoff - 1 })).classification, 'eligible');
    for (const timestamp of [cutoff, cutoff + 1, cutoff + 30 * 86400000]) {
      assert.equal(result(ordinary({ update_time: timestamp }), ordinary()).classification, 'protected');
      assert.equal(result(ordinary(), ordinary({ update_time: timestamp })).classification, 'protected');
    }
  });

  test('epoch seconds, epoch milliseconds, and zoned ISO timestamps are supported', () => {
    for (const timestamp of [1577836800, 1577836800000, '2020-01-01T00:00:00Z', '2020-01-01T02:30:00+02:30']) {
      assert.equal(result(ordinary({ update_time: timestamp }), ordinary({ update_time: timestamp })).classification, 'eligible');
    }
    const boundarySeconds = Date.parse(POLICY.cutoffAt) / 1000;
    assert.equal(result(ordinary({ update_time: boundarySeconds }), ordinary()).classification, 'protected');
  });

  test('alternate update timestamp keys require the same trusted evidence', () => {
    for (const key of ['updated_at', 'updatedAt']) {
      const alternate = ordinary();
      delete alternate.update_time;
      alternate[key] = '2020-01-01T00:00:00.000Z';
      assert.equal(result(alternate, alternate).classification, 'eligible');
    }
  });

  test('an old creation time cannot substitute for missing activity or override recent activity', () => {
    const missingUpdate = ordinary({ create_time: '2010-01-01T00:00:00Z' });
    delete missingUpdate.update_time;
    assert.equal(result(missingUpdate, ordinary()).classification, 'unverified');
    assert.equal(result(ordinary(), missingUpdate).classification, 'unverified');
    const recentlyActive = ordinary({ create_time: '2010-01-01T00:00:00Z', update_time: POLICY.cutoffAt });
    assert.equal(result(ordinary(), recentlyActive).classification, 'protected');
  });

  test('the newest valid timestamp wins across update aliases and creation timestamps', () => {
    assert.equal(result(ordinary(), ordinary({ updated_at: POLICY.cutoffAt })).classification, 'protected');
    assert.equal(result(ordinary(), ordinary({ create_time: POLICY.cutoffAt })).classification, 'protected');
    assert.equal(result(ordinary({ update_time: POLICY.cutoffAt }), ordinary()).classification, 'protected');
  });

  test('malformed present timestamps fail closed even beside a valid old timestamp', () => {
    for (const timestamp of [null, undefined, '', 'bad date', '2020-01-01', '2020-01-01T00:00:00', false, [], {}, NaN, Infinity]) {
      assert.equal(result(ordinary(), ordinary({ update_time: timestamp })).classification, 'unverified');
      assert.equal(result(ordinary(), ordinary({ updated_at: timestamp })).classification, 'unverified');
      if (timestamp !== null && timestamp !== undefined) assert.equal(result(ordinary(), ordinary({ create_time: timestamp })).classification, 'unverified');
    }
  });

  test('impossible calendar dates cannot normalize into eligible activity', () => {
    for (const value of ['2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '2026-04-31T00:00:00+01:00']) {
      assert.equal(S.timestampMillis(value), null);
      assert.equal(result(ordinary(), ordinary({ update_time: value })).classification, 'unverified');
    }
    assert.equal(result(ordinary(), ordinary({ update_time: '2024-02-29T00:00:00Z' })).classification, 'eligible');
  });
});

describe('complete pagination is mandatory', () => {
  test('an unknown total requires an empty terminal page, not merely a short page', () => {
    assert.equal(S.normalizeListPage({ items: [ordinary()], total: null }, 0, 100).done, false);
    assert.equal(S.normalizeListPage({ items: [] }, 1, 100).done, true);
  });

  test('known totals never end a nonempty page and cannot invalidate an empty terminal page', () => {
    assert.equal(S.normalizeListPage({ items: [ordinary()], total: 1, offset: 0 }, 0, 100).done, false);
    assert.equal(S.normalizeListPage({ items: [ordinary()], total: 2, offset: 0 }, 0, 100).done, false);
    assert.equal(S.normalizeListPage({ items: [ordinary()], total: 0, offset: 0 }, 0, 100).done, false);
    assert.equal(S.normalizeListPage({ items: [], total: 9000, offset: 1 }, 1, 100).done, true);
  });

  test('unknown advisory totals do not invalidate otherwise usable pages', () => {
    for (const total of [undefined, null, -1, '10', {}, false]) {
      const page = S.normalizeListPage({ items: [ordinary()], total }, 0, 100);
      assert.equal(page.done, false);
      assert.equal(page.total, null);
    }
  });

  test('incomplete, malformed, or misaligned list pages still stop scanning', () => {
    for (const page of [
      { items: [], offset: 100 },
      { items: [ordinary()], has_missing_conversations: true },
      { items: {} },
      null
    ]) assert.throws(() => S.normalizeListPage(page, 0, 100), S.SafetyError);
    assert.throws(() => S.normalizeListPage({ items: [ordinary(), ordinary({ id: B })] }, 0, 1), S.SafetyError);
  });

  test('Project pagination requires an explicit terminal cursor', () => {
    assert.equal(S.normalizeCursorPage({ items: [], cursor: null }).done, true);
    assert.equal(S.normalizeCursorPage({ items: [ordinary()], cursor: 'next' }).done, false);
    assert.equal(S.normalizeCursorPage({ items: [ordinary()], next_cursor: 12 }).cursor, 12);
    for (const page of [
      { items: [] },
      { items: [], cursor: 'next' },
      { items: [], cursor: '' },
      { items: [], cursor: false },
      { items: [], cursor: -1 },
      { items: [], cursor: null, next_cursor: 'different' }
    ]) assert.throws(() => S.normalizeCursorPage(page), S.SafetyError);
  });

  test('Project IDs must be valid before becoming request path components', () => {
    assert.equal(S.normalizeProject({ gizmo: { gizmo: { id: 'g-p-project', display: { name: 'My project' } } } }).id, 'g-p-project');
    assert.throws(() => S.normalizeProject({ gizmo: { gizmo: { id: '../conversations' } } }), S.SafetyError);
    assert.throws(() => S.normalizeProject({ id: 'g-p-project' }), S.SafetyError);
  });
});

describe('overlapping history retains every protective observation', () => {
  test('identical native metadata deduplicates without conflict regardless of key order', () => {
    const first = ordinary({ metadata: { project_id: null, is_starred: false } });
    const next = Object.fromEntries(Object.entries(ordinary({ metadata: { is_starred: false, project_id: null } })).reverse());
    const merged = S.mergeHistoryRecords(first, next);
    assert.equal(merged._historyConflict === true, false);
    assert.equal(result(merged, ordinary()).classification, 'eligible');
  });

  test('pin and Project observations remain protected after later unpinned/unassociated rows', () => {
    const pinned = S.mergeHistoryRecords(S.mergeHistoryRecords(ordinary(), ordinary({ is_starred: true })), ordinary());
    const associated = S.mergeHistoryRecords(S.mergeHistoryRecords(ordinary(), ordinary({ gizmo_id: 'g-p-project' })), ordinary());
    assert.equal(pinned._historyConflict, true);
    assert.equal(pinned._historyPinned, true);
    assert.equal(associated._historyConflict, true);
    assert.equal(associated._historyAssociated, true);
    assert.equal(result(S.metadataOnly(pinned), ordinary()).classification, 'protected');
    assert.equal(result(S.metadataOnly(associated), ordinary()).classification, 'protected');
  });

  test('recent activity and conflict markers survive a later older duplicate', () => {
    const recent = ordinary({ update_time: POLICY.cutoffAt });
    const merged = S.mergeHistoryRecords(S.mergeHistoryRecords(ordinary(), recent), ordinary());
    assert.equal(merged._historyConflict, true);
    assert.equal(merged._historyLatestActivity, Date.parse(POLICY.cutoffAt));
    assert.equal(S.activityTime(S.metadataOnly(merged)).time, Date.parse(POLICY.cutoffAt));
    assert.equal(result(merged, ordinary()).classification, 'protected');
  });

  test('merging different chat IDs is still rejected', () => {
    assert.throws(() => S.mergeHistoryRecords(ordinary(), ordinary({ id: B })), S.SafetyError);
  });
});

describe('clear exclusions without irrelevant metadata failures', () => {
  test('known archived scope excludes a chat without requiring unrelated metadata', () => {
    const archived={id:A,is_archived:true};
    assert.equal(result(archived,archived).classification,'protected');
    assert.match(result(archived,archived).reason,/archived-chat rule/);
  });

  test('including archived chats still requires all other selected rules', () => {
    const policy={...POLICY,includeArchived:true};
    assert.equal(S.classifyConversation(ordinary({is_archived:true}),ordinary({is_archived:true}),new Set(),policy).classification,'eligible');
    assert.equal(S.classifyConversation({id:A,is_archived:true},ordinary(),new Set(),policy).classification,'unverified');
    assert.equal(S.classifyConversation(ordinary(),ordinary(),new Set(),{...POLICY,includeArchived:'true'}).classification,'unverified');
  });

  test('an empty optional creation value does not invalidate valid last activity', () => {
    for (const value of [null,undefined]) {
      assert.equal(result(ordinary({create_time:value}),ordinary({created_at:value})).classification,'eligible');
      const withoutUpdate=ordinary({create_time:value}); delete withoutUpdate.update_time;
      assert.equal(result(withoutUpdate,ordinary()).classification,'unverified');
    }
  });

  test('a recent activity observation excludes a chat even if pin or Project data is missing', () => {
    const recent={id:A,update_time:POLICY.cutoffAt};
    assert.equal(result(recent,recent).classification,'protected');
    assert.match(result(recent,recent).reason,/age rule/);
    assert.equal(result(ordinary({_historyConflict:true,update_time:POLICY.cutoffAt}),ordinary()).classification,'protected');
    assert.equal(result({id:A,update_time:'2020-01-01T00:00:00Z'},ordinary()).classification,'unverified');
  });

  test('a title change does not create a safety conflict', () => {
    const merged=S.mergeHistoryRecords(ordinary({title:'Original title'}),ordinary({title:'Renamed title'}));
    assert.equal(merged._historyConflict===true,false);
    assert.equal(result(merged,ordinary()).classification,'eligible');
  });

  test('equivalent validated ID aliases do not create a safety conflict', () => {
    const {id,...rest}=ordinary();
    const merged=S.mergeHistoryRecords(ordinary(),{...rest,conversation_id:id});
    assert.equal(merged._historyConflict===true,false);
    assert.equal(result(merged,ordinary()).classification,'eligible');
    assert.throws(()=>S.mergeHistoryRecords(ordinary(),{...rest,id:A,conversation_id:B}),S.SafetyError);
  });

  test('ignoring titles and ID aliases does not hide changed protection or activity fields', () => {
    const pinned=S.mergeHistoryRecords(ordinary({title:'Original'}),ordinary({title:'New',is_starred:true}));
    const project=S.mergeHistoryRecords(ordinary({title:'Original'}),ordinary({title:'New',project_id:'g-project'}));
    const changedTime=S.mergeHistoryRecords(ordinary({title:'Original'}),ordinary({title:'New',update_time:'2021-01-01T00:00:00Z'}));
    assert.equal(pinned._historyConflict,true);
    assert.equal(project._historyConflict,true);
    assert.equal(changedTime._historyConflict,true);
    assert.equal(result(pinned,ordinary()).classification,'protected');
    assert.equal(result(project,ordinary()).classification,'protected');
    assert.equal(result(changedTime,ordinary()).classification,'unverified');
  });
});

describe('selected protection rules are explicit and independent', () => {
  const classify=(list,detail,options,index=new Set())=>S.classifyConversation(list,detail,index,{...POLICY,...options});

  test('omitted options keep the checked pin and Project defaults', () => {
    assert.equal(classify(ordinary({is_starred:true}),ordinary(),{}).classification,'protected');
    assert.equal(classify(ordinary(),ordinary(),{},new Set([A])).classification,'protected');
  });

  test('only unchecking the pin rule can permit an old pinned conversation', () => {
    const pinned=ordinary({is_starred:true,pinned_time:'2020-01-01T00:00:00Z'});
    assert.equal(classify(pinned,pinned,{keepPinned:false}).classification,'eligible');
    assert.equal(classify(pinned,pinned,{keepPinned:true}).classification,'protected');
    assert.equal(classify(pinned,ordinary({project_id:'g-project'}),{keepPinned:false}).classification,'protected');
  });

  test('only unchecking the Project rule can permit indexed or associated old chats', () => {
    const project=ordinary({project_id:'g-project'});
    assert.equal(classify(project,project,{keepProjects:false},new Set([A])).classification,'eligible');
    assert.equal(classify(project,project,{keepProjects:true},new Set([A])).classification,'protected');
    assert.equal(classify(project,ordinary({is_starred:true}),{keepProjects:false}).classification,'protected');
  });

  test('metadata for an unchecked rule is not required but the checked rule still applies', () => {
    const noPin=ordinary(); delete noPin.pinned_time; delete noPin.is_starred;
    const noProject=ordinary(); delete noProject.gizmo_id; delete noProject.conversation_template_id;
    assert.equal(classify(noPin,noPin,{keepPinned:false}).classification,'eligible');
    assert.equal(classify(noProject,noProject,{keepProjects:false}).classification,'eligible');
    assert.equal(classify(noPin,noPin,{keepProjects:false}).classification,'unverified');
    assert.equal(classify(noProject,noProject,{keepPinned:false}).classification,'unverified');
  });

  test('disabling both optional exclusions never disables identity, activity or conflict checks', () => {
    const options={keepPinned:false,keepProjects:false};
    const raw={id:A,update_time:'2020-01-01T00:00:00Z'};
    assert.equal(classify(raw,raw,options).classification,'eligible');
    assert.equal(classify(raw,{...raw,id:B},options).classification,'unverified');
    assert.equal(classify(raw,{...raw,update_time:null},options).classification,'unverified');
    assert.equal(classify(raw,{...raw,update_time:POLICY.cutoffAt},options).classification,'protected');
    assert.equal(classify({...raw,_historyConflict:true},raw,options).classification,'unverified');
    assert.equal(classify(raw,{...raw,is_visible:false},options).classification,'protected');
  });

  test('malformed flag values cannot opt out or authorize deletion', () => {
    for (const value of [null,undefined,0,1,'false',[],{}]) {
      for (const key of ['keepPinned','keepProjects']) assert.equal(classify(ordinary(),ordinary(),{[key]:value}).classification,'unverified');
    }
  });
});

describe('workspace scope and private metadata', () => {
  const account = (id, extra = {}) => ({ account: { account_id: id, structure: 'personal', is_deactivated: false, ...extra } });

  test('uses the exact selected workspace cookie', () => {
    const data = { accounts: { one: account('account-personal'), two: account('account-business', { structure: 'workspace', name: 'Business' }) } };
    assert.equal(S.resolveAccount(data, 'two').id, 'account-business');
    assert.throws(() => S.resolveAccount(data, ''), /ambiguous/i);
    assert.throws(() => S.resolveAccount(data, 'missing'), /could not be matched/i);
  });

  test('allows a single unambiguous active account when no cookie exists', () => {
    assert.equal(S.resolveAccount({ accounts: { one: account('account-personal') } }, '').id, 'account-personal');
  });

  test('refuses unavailable accounts and header injection', () => {
    assert.throws(() => S.resolveAccount({ accounts: { one: account('account-personal', { is_deactivated: true }) } }, 'one'), S.SafetyError);
    assert.throws(() => S.resolveAccount({ accounts: { one: account('account\r\nInjected: header') } }, 'one'), S.SafetyError);
  });

  test('metadata retained by the engine excludes message bodies and tokens', () => {
    const raw = ordinary({ title: '<script>alert(1)</script>', accessToken: 'secret', mapping: { message: 'private text' }, messages: ['private'], metadata: { gizmo_id: null, project_new: 'keep', content: 'secret' }, project_membership_v2: 'keep' });
    const clean = S.metadataOnly(raw);
    assert.equal(clean.accessToken, undefined);
    assert.equal(clean.mapping, undefined);
    assert.equal(clean.messages, undefined);
    assert.equal(clean.metadata.content, undefined);
    assert.equal(clean.metadata.project_new, 'keep');
    assert.equal(clean.project_membership_v2, 'keep');
    assert.equal(clean.title, raw.title);
  });

  test('metadata projection retains every pin and activity guard, including unfamiliar pin keys', () => {
    const raw = ordinary({ isPinned: true, pinned_at: '2020-01-01T00:00:00Z', updatedAt: '2020-01-02T00:00:00Z', created_at: '2020-01-01T00:00:00Z', createdAt: '2020-01-01T00:00:00Z', pin_state_v2: { active: true }, metadata: { is_starred: true, pin_extra_v2: 'unknown', content: 'secret text' }, mapping: { message: 'secret text' } });
    const clean = S.metadataOnly(raw);
    for (const key of ['pinned_time', 'is_starred', 'isPinned', 'pinned_at', 'update_time', 'updatedAt', 'created_at', 'createdAt', 'pin_state_v2']) assert.deepEqual(clean[key], raw[key]);
    assert.equal(clean.metadata.is_starred, true);
    assert.equal(clean.metadata.pin_extra_v2, 'unknown');
    assert.equal(clean.metadata.content, undefined);
    assert.equal(clean.mapping, undefined);
  });

  test('metadata projection keeps the adapter’s sticky history-conflict marker', () => {
    assert.equal(S.metadataOnly(ordinary({ _historyConflict: true }))._historyConflict, true);
  });
});
