import 'dotenv/config';
import { DEMO_PASSWORD } from './seed.js';
import { seedPlatformDemo } from './platform/demo.js';

seedPlatformDemo();
console.log(`Demo platform loaded: 3 academies. All demo accounts use the password ${DEMO_PASSWORD}.`);
console.log('  Platform owner: superadmin@academy.test');
console.log('  Academies: admin@academy.test (Premium) · admin@edenstrikers.test (trial) · admin@lordsjuniors.test (lapsed)');
