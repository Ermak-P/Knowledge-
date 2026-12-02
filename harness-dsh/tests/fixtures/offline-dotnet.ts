import assert from 'node:assert/strict'
import { cpSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function copyOfflineDotnetFixture(root){
  const feed=fileURLToPath(new URL('../../vendor/nuget/',import.meta.url))
  assert(existsSync(feed)&&readdirSync(feed).some(name=>name.endsWith('.nupkg')),
    'Missing checked-in NuGet fixture packages: '+feed)
  cpSync(new URL('../../fixtures/dotnet/',import.meta.url),root,{recursive:true,filter:path=>!/[\\/](bin|obj|TestResults|\.idea)$/i.test(path)})
  const xml=value=>value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  // Only the disposable fixture is configured. Never change user/global NuGet settings.
  writeFileSync(join(root,'NuGet.Config'), '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources><clear/><add key="fixture-offline" value="'+xml(feed)+'"/></packageSources>\n  <fallbackPackageFolders><clear/></fallbackPackageFolders>\n  <config><add key="globalPackagesFolder" value="obj/nuget-packages"/></config>\n</configuration>\n')
}
