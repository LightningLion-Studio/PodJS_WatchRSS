import {legacyCloudBackground} from '../../src/cloud/background-v1';
// Exercise the legacy restore path even when the production worker uses v2/v3.
export default legacyCloudBackground(true);
