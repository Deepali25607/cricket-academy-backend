import 'dotenv/config';
import { seed, DEMO_PASSWORD } from './seed.js';

seed();
console.log(`Demo data loaded. All demo accounts use the password ${DEMO_PASSWORD}.`);
