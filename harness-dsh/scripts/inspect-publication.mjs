// Explicit read-only operator inspection. Always blocked; no recovery mutation.
import {inspectPublicationJournal} from '../src/core/testing/publication-recovery.ts'
const [workspace,journal]=process.argv.slice(2)
if(!workspace||!journal||process.argv.length!==4){console.error('Usage: npm run inspect:publication -- <absolute workspace> <absolute journal>');process.exitCode=2}
else {console.log(JSON.stringify(inspectPublicationJournal({workspace,journal}),null,2));process.exitCode=2}
