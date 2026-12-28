import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparedTests, namedTests, readReport, type ReportedTest } from '../src/test-report.js';

const root = '/tmp/candidate';

// Real reports, shortened: Node.js 24, Vitest 4, pytest 9 and Playwright 1.
test('the report of each test runner says which tests passed, which were skipped, and where they are', () => {
  assert.deepEqual(readReport(`<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testsuite name="group &lt;1> &amp; &quot;two&quot;" time="0.002" disabled="0" errors="0" tests="3" failures="0" skipped="1" hostname="host">
		<testcase name="inner" time="0.000600" classname="group &lt;1> &amp; &quot;two&quot;" file="/tmp/candidate/test/a.test.js"/>
		<testcase name="later" time="0.000097" classname="group &lt;1> &amp; &quot;two&quot;" file="/tmp/candidate/test/a.test.js">
			<skipped type="skipped" message="true"/>
		</testcase>
		<testsuite name="deep" time="0.000279" tests="1">
			<testcase name="x" time="0.000114" classname="group &lt;1> &amp; &quot;two&quot;.deep" file="/tmp/candidate/test/a.test.js"/>
		</testsuite>
	</testsuite>
	<testcase name="line&#10;break é" time="0.000112" classname="test" file="/tmp/candidate/test/a.test.js"/>
	<testcase name="to do" time="0.000190" classname="test" file="/tmp/candidate/test/a.test.js" failure="&lt;no> ]]> --> x">
		<skipped type="todo" message="soon"/>
		<failure type="testCodeFailure" message="&lt;no> ]]> --> x">
[Error [ERR_TEST_FAILURE]: &lt;no> ]]> --> x] { code: 'ERR_TEST_FAILURE' }
		</failure>
	</testcase>
	<testcase name="fails" time="0.000190" classname="test" file="/tmp/candidate/test/a.test.js"><failure type="testCodeFailure" message="no"></failure></testcase>
	<testcase name="test/helper.mjs" time="0.023952" classname="test" file="/tmp/candidate/test/helper.mjs"/>
	<!-- tests 7 -->
</testsuites>
`, root), [
    { name: 'group <1> & "two" > inner', file: 'test/a.test.js' }, { name: 'group <1> & "two" > later', file: 'test/a.test.js', skipped: true },
    { name: 'group <1> & "two" > deep > x', file: 'test/a.test.js' }, { name: 'line\nbreak é', file: 'test/a.test.js' },
    { name: 'to do', file: 'test/a.test.js', skipped: true },
  ], 'Node.js: neither what fails, nor a file without any test');
  assert.deepEqual(readReport(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="0" errors="0" time="0.009">
    <testsuite name="test/b.test.js" timestamp="2026-12-27T21:01:47.240Z" hostname="host" tests="3" failures="0" errors="0" skipped="1" time="0.007">
        <testcase classname="test/b.test.js" name="group &lt;1&gt; &gt; inner &quot;q&quot;" time="0.001571267">
            <system-out>
&lt;x&gt;

            </system-out>
        </testcase>
        <testcase classname="test/b.test.js" name="group &lt;1&gt; &gt; later" time="0">
            <skipped/>
        </testcase>
    </testsuite>
</testsuites>
`, root), [{ name: 'group <1> > inner "q"', file: 'test/b.test.js' }, { name: 'group <1> > later', file: 'test/b.test.js', skipped: true }], 'Vitest');
  assert.deepEqual(readReport('<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="0" skipped="2" tests="4" time="0.019" hostname="host">'
    + '<testcase classname="tests.test_shelf" name="test_adds[1]" time="0.000" /><testcase classname="tests.test_shelf" name="test_later" time="0.000"><skipped type="pytest.skip" message="later &lt;x&gt;">'
    + '/tmp/candidate/tests/test_shelf.py:4: later &lt;x&gt;</skipped></testcase><testcase classname="tests.test_shelf" name="test_known" time="0.000"><skipped type="pytest.xfail" message="" /></testcase>'
    + '<testcase classname="tests.test_shelf.TestShelf" name="test_in" time="0.000" /></testsuite></testsuites>', root), [
    { name: 'pytest > test_adds[1]', file: 'tests/test_shelf.py' }, { name: 'pytest > test_later', file: 'tests/test_shelf.py', skipped: true },
    { name: 'pytest > test_known', file: 'tests/test_shelf.py', skipped: true }, { name: 'pytest > test_in', file: 'tests/test_shelf.py' },
  ], 'pytest');
  assert.deepEqual(readReport(`<testsuites id="" name="" tests="2" failures="0" skipped="1" errors="0" time="0.564294">
<testsuite name="tests/a.spec.js" timestamp="2026-12-27T21:09:17.477Z" hostname="" tests="2" failures="0" skipped="1" time="0.004" errors="0">
<testcase name="group › inner &lt;1&gt;" classname="tests/a.spec.js" time="0.004">
</testcase>
<testcase name="later" classname="tests/a.spec.js">
<properties>
<property name="skip" value="">
</property>
</properties>
<skipped>
</skipped>
</testcase>
</testsuite>
</testsuites>`, root), [{ name: 'group › inner <1>', file: 'tests/a.spec.js' }, { name: 'later', file: 'tests/a.spec.js', skipped: true }], 'Playwright');
});

test('a report that cannot be read, is empty or never ends says nothing, and does not hold the worker', () => {
  const cases = '<testcase name="a"/>';
  assert.deepEqual(readReport(cases + '<![CDATA[<testcase name="b"/>]]><!-- <testcase name="c"/> -->' + cases, root), [{ name: 'a' }, { name: 'a' }]);
  for (const text of ['', 'no tests', '<testsuites></testsuites>', cases + '<testcase name="b"', cases + '<!-- ', cases + '<testcase name=b/>', '<testsuite name="s">'.repeat(51) + cases]) {
    assert.equal(readReport(text, root), undefined, text.slice(0, 40));
  }
  assert.deepEqual(readReport('<testcase name="' + '&#1;'.repeat(400) + '"/>', root), [{ name: '\u0001'.repeat(300) }]);
  assert.equal(readReport(cases.repeat(5000), root)?.length, 5000);
  assert.equal(readReport(cases.repeat(5001), root), 'too long', 'not the same as no report');
  assert.equal(readReport(('<testcase name="' + '&#1;'.repeat(300) + '"/>').repeat(400), root), 'too long', 'for a message of the worker');
  const start = performance.now();
  for (const part of ['<', '<a ', '</a>', '<a b="c" ', '<testsuite name="' + '.A'.repeat(200) + '">', '<testcase classname="' + '.A'.repeat(200) + '"/>']) readReport(part.repeat(4_000_000 / part.length), root);
  assert.ok(performance.now() - start < 5000);
});

test('tests are compared by name, whatever changes in a name from one run to the next', () => {
  const named = (...names: string[]): ReportedTest[] => names.map((name) => ({ name, file: 'test/a.test.js' }));
  const skipped = (...names: string[]): ReportedTest[] => named(...names).map((item) => ({ ...item, skipped: true }));
  assert.deepEqual(comparedTests(named('adds', 'removes'), named('removes', 'sorts', 'adds')), { lost: [], skipped: [] });
  assert.deepEqual(comparedTests(named('adds', 'removes'), named('removes', 'sorts', 'counts')), { lost: named('adds'), skipped: [] }, 'more tests than before, and one is gone');
  assert.deepEqual(comparedTests(named('adds', 'adds'), named('adds')), { lost: named('adds'), skipped: [] }, 'two of the same name');
  assert.deepEqual(comparedTests(named('adds', 'removes'), [...named('removes'), ...skipped('adds')]), { lost: named('adds'), skipped: [] }, 'told once');
  assert.deepEqual(comparedTests([...named('adds'), ...skipped('later')], [...named('adds'), ...skipped('later', 'sorts')]), { lost: [], skipped: skipped('sorts') });
  assert.deepEqual(comparedTests(named('took 12 ms', 'on 2026-12-27', 'id 3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'at a1b2c3d4'), named('took 9 ms', 'on 2027-01-04', 'id 9b2d1c3e-0000-4bcd-8ef0-1234567890ab', 'at 99ffee00')), { lost: [], skipped: [] });
  assert.deepEqual(comparedTests(named('in /tmp/shelf-aB3dKx/books'), named('in /tmp/shelf-Zq81Lm/books')), { lost: [], skipped: [] });
  assert.deepEqual(comparedTests(named('adds'), named('adds > negative')), { lost: [], skipped: [] }, 'given tests of its own, which makes it a suite');
  assert.deepEqual(comparedTests(named('adds'), skipped('adds > negative')).lost, named('adds'));
  assert.deepEqual(comparedTests(named('formats', 'formats > json'), named('formats > json')).lost, named('formats'), 'a suite of the same name was there before');
  assert.deepEqual(comparedTests(named('page 1', 'page 2', 'page 3'), named('page 1', 'page 3')), { lost: named('page 2'), skipped: [] }, 'the right one is named');
  assert.equal(comparedTests([{ name: 'us1 adds', file: 'test/us1.test.js' }], [{ name: 'us2 adds', file: 'test/us2.test.js' }]).lost.length, 1, 'a file is told by its whole name');
  assert.equal(namedTests([...named('adds'), { name: 'x'.repeat(200) }, ...named('1', '2', '3', '4', '5')]),
    '"adds" (test/a.test.js), "' + 'x'.repeat(119) + '…", "1" (test/a.test.js), "2" (test/a.test.js), "3" (test/a.test.js) and 2 more');
});
