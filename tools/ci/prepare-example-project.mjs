// Use synthetic SDK inputs even on forks with no Firebase account or repository secrets.
import { readFileSync, writeFileSync } from 'node:fs';

const config = new URL('../../config/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('project.example.json', config), 'utf8'));
const { projectId, web } = example;
const number = web.messagingSenderId;
if (projectId !== 'household-ci-example' || number !== '987654321001') throw Error('CI_PROJECT_INVALID');
web.apiKey = 'AI' + 'za' + 'x'.repeat(35);
// The device runner locates the app by this package name.
example.androidPackageName = 'com.household.account';
const android = {
  project_info: { project_id: projectId, project_number: number, storage_bucket: web.storageBucket },
  client: [{
    client_info: { mobilesdk_app_id: '1:' + number + ':android:0123456789abcdef',
      android_client_info: { package_name: example.androidPackageName } },
    oauth_client: [{ client_type: 3, client_id: number + '-example.apps.googleusercontent.com' }],
    api_key: [{ current_key: web.apiKey }],
  }],
  configuration_version: '1',
};
for (const [name, data] of [['project.local.json', example], ['google-services.json', android]]) {
  writeFileSync(new URL(name, config), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}
