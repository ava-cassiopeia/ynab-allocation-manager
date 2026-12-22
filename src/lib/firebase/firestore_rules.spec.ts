import {signInAnonymously} from 'firebase/auth';
import {doc, getDoc, setDoc} from 'firebase/firestore';

import {auth, db} from './app';

describe('Firestore rules for users', () => {
  it('lets a user read, but not write, their own document', async () => {
    const {user} = await signInAnonymously(auth);
    const userDoc = doc(db, 'users', user.uid);

    await expectAsync(getDoc(userDoc)).toBeResolved();
    await expectAsync(
      setDoc(userDoc, {ynabUserId: 'someone_else'}),
    ).toBeRejectedWith(jasmine.objectContaining({code: 'permission-denied'}));
  });
});
