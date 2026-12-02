import {Injectable, computed, signal, effect, inject} from '@angular/core';
import {User} from 'firebase/auth';
import {
  Unsubscribe,
  onSnapshot,
  query,
  collection,
  where,
  addDoc,
  getDocs,
  updateDoc,
  doc,
  deleteDoc,
  writeBatch,
} from 'firebase/firestore';
import {BudgetSummary, Category} from 'ynab';

import {
  AccountMetadata,
  AccountMetadataSchema,
} from '../models/account_metadata';
import {
  AbsoluteSplitAllocation,
  Allocation,
  LegacyAllocationSchema,
  SingleAllocation,
} from '../models/allocation';
import {AuthStorage} from '../firebase/auth_storage';
import {SettingsStorage} from '../firebase/settings_storage';
import {UserMetadata} from '../models/user_metadata';
import {YnabStorage, YnabStorageStatus} from '../ynab/ynab_storage';
import {db} from '../firebase/app';

@Injectable({providedIn: 'root'})
export class FirestoreStorage {
  readonly userMetadata = signal<UserMetadata | null>(null);

  private readonly rawAllocations = signal<Allocation[]>([]);
  private readonly rawAccountMetadata = signal<Map<AccountId, AccountMetadata>>(
    new Map(),
  );

  private readonly ynabStorage = inject(YnabStorage);
  private readonly authStorage = inject(AuthStorage);
  private readonly settingsStorage = inject(SettingsStorage);

  // Allocations / account metadata sorted by whether they still match YNAB
  // data. Everything counts as used until YNAB storage is ready.
  private readonly filteredAllocations = computed<FilteredAllocations>(() =>
    this.filterUnusedAllocations(this.rawAllocations()),
  );
  private readonly filteredAccountMetadata = computed<FilteredAccountMetadata>(
    () =>
      this.filterUnusedAccountMetadata([...this.rawAccountMetadata().values()]),
  );

  readonly allocations = computed<Allocation[]>(
    () => this.filteredAllocations().used,
  );
  readonly accountMetadata = computed<Map<AccountId, AccountMetadata>>(
    () =>
      new Map(this.filteredAccountMetadata().used.map(m => [m.accountId, m])),
  );

  constructor() {
    // Keep user settings in sync while a user is logged in.
    effect(onCleanup => {
      const user = this.authStorage.currentUser();
      if (user === null) return;

      onCleanup(this.listenForSettingsUpdates(user));
    });

    // Keep allocations and account metadata in sync for the selected budget.
    effect(onCleanup => {
      const user = this.authStorage.currentUser();
      const budget = this.ynabStorage.selectedBudget();

      if (user === null || budget === null) {
        this.rawAllocations.set([]);
        this.rawAccountMetadata.set(new Map());
        return;
      }

      const unsubAllocations = this.listenForAllocationsUpdates(user, budget);
      const unsubAccounts = this.listenForAccountUpdates(user, budget);
      onCleanup(() => {
        unsubAllocations();
        unsubAccounts();
      });
    });

    // Keep user metadata in sync while a user is logged in.
    effect(onCleanup => {
      const user = this.authStorage.currentUser();
      if (user === null) {
        this.userMetadata.set(null);
        return;
      }

      onCleanup(this.listenForMetadataUpdates(user));
    });

    // Update the API token needed to reach YNAB, once it is available through
    // the user's settings.
    effect(() => {
      const metadata = this.userMetadata();
      if (metadata === null) {
        this.ynabStorage.apiKey.set(null);
      } else {
        this.ynabStorage.apiKey.set(metadata.lastToken.access_token);
      }
    });

    // Cull allocations that no longer match YNAB data.
    effect(() => {
      const {unused} = this.filteredAllocations();
      if (unused.length > 0) {
        void this.cullUnusedAllocations(unused);
      }
    });

    // Cull account metadata that no longer matches YNAB data.
    effect(() => {
      const {unused} = this.filteredAccountMetadata();
      if (unused.length > 0) {
        void this.cullUnusedAccountMetadata(unused);
      }
    });
  }

  /**
   * We never really want there to be multiple allocations per category (maybe
   * a cool future feature?), so if there is one, update it instead of adding
   * a new allocation.
   */
  async upsertAllocation(allocation: Allocation) {
    const user = this.authStorage.currentUser();
    if (user === null) return;

    const budget = this.ynabStorage.selectedBudget();
    if (budget === null) return;

    const allocationsQuery = query(
      collection(db, 'allocations'),
      where('userId', '==', user.uid),
      where('categoryId', '==', allocation.categoryId),
      where('budgetId', '==', budget.id),
    );
    const querySnapshot = await getDocs(allocationsQuery);

    const existingAllocation = querySnapshot.docs[0] ?? null;

    if (existingAllocation === null) {
      await addDoc(
        collection(db, 'allocations'),
        allocation.toSchema(this.assertUser().uid),
      );
    } else {
      await updateDoc(existingAllocation.ref, {
        ...allocation.toSchema(user.uid),
      });
    }
  }

  /**
   * We never really want there to be multiple account metadata entries per
   * account, so if there is one, just update it.
   */
  async upsertAccount(account: AccountMetadata) {
    const user = this.authStorage.currentUser();
    if (user === null) return;

    const budget = this.ynabStorage.selectedBudget();
    if (budget === null) return;

    const accountsQuery = query(
      collection(db, 'accounts'),
      where('userId', '==', user.uid),
      where('budgetId', '==', budget.id),
      where('accountId', '==', account.accountId),
    );
    const querySnapshot = await getDocs(accountsQuery);

    const existingAccount = querySnapshot.docs[0] ?? null;

    if (existingAccount === null) {
      await addDoc(
        collection(db, 'accounts'),
        account.toSchema(this.assertUser().uid),
      );
    } else {
      await updateDoc(existingAccount.ref, {
        ...account.toSchema(user.uid),
      });
    }
  }

  async clearAllocationForCategory(category: Category) {
    const user = this.authStorage.currentUser();
    if (user === null) return;

    const budget = this.ynabStorage.selectedBudget();
    if (budget === null) return;

    const allocationsQuery = query(
      collection(db, 'allocations'),
      where('userId', '==', user.uid),
      where('categoryId', '==', category.id),
      where('budgetId', '==', budget.id),
    );
    const querySnapshot = await getDocs(allocationsQuery);

    const promises: Promise<void>[] = [];
    querySnapshot.forEach(doc => {
      promises.push(deleteDoc(doc.ref));
    });
    await Promise.all(promises);
  }

  async clearAllocationsForBudget() {
    const user = this.authStorage.currentUser();
    if (user === null) return;

    const budget = this.ynabStorage.selectedBudget();
    if (budget === null) return;

    const deleteQuery = query(
      collection(db, 'allocations'),
      where('userId', '==', user.uid),
      where('budgetId', '==', budget.id),
    );
    const snapshot = await getDocs(deleteQuery);
    if (snapshot.empty) return;

    const batch = writeBatch(db);
    snapshot.docs.forEach(doc => {
      batch.delete(doc.ref);
    });
    await batch.commit();
  }

  async reconcileMetadata(metadata: AccountMetadata) {
    await this.upsertAccount(metadata.reconcile());
  }

  private assertUser(): User {
    const user = this.authStorage.currentUser();
    if (user === null) {
      throw new Error("User doesn't exist yet!");
    }

    return user;
  }

  private listenForAllocationsUpdates(
    forUser: User,
    forBudget: BudgetSummary,
  ): Unsubscribe {
    // Update local copy of allocations whenever the user's allocations change
    // in the database.
    const allocationsQuery = query(
      collection(db, 'allocations'),
      where('userId', '==', forUser.uid),
      where('budgetId', '==', forBudget.id),
    );
    return onSnapshot(allocationsQuery, querySnapshot => {
      const allocations: Allocation[] = [];
      querySnapshot.forEach(doc => {
        allocations.push(
          Allocation.fromSchema(doc.id, doc.data() as LegacyAllocationSchema),
        );
      });

      this.rawAllocations.set(allocations);
    });
  }

  private async cullUnusedAllocations(unused: Allocation[]): Promise<void> {
    const batch = writeBatch(db);

    for (const alloc of unused) {
      if (alloc.id === null) continue;

      batch.delete(doc(db, 'allocations', alloc.id));
    }

    await batch.commit();
  }

  /**
   * Sorts all of the provided allocations by whether they are used or not.
   * Each allocation is compared against the current list of accounts in YNAB
   * to determine whether it is used.
   */
  private filterUnusedAllocations(
    allocations: Allocation[],
  ): FilteredAllocations {
    if (this.ynabStorage.status() !== YnabStorageStatus.READY) {
      return {
        used: allocations,
        unused: [],
      };
    }

    const used: Allocation[] = [];
    const unused: Allocation[] = [];

    for (const allocation of allocations) {
      const accountIds: string[] = [];
      const categoryIds: string[] = [];
      if (allocation instanceof SingleAllocation) {
        categoryIds.push(allocation.categoryId);
        accountIds.push(allocation.accountId);
      } else if (allocation instanceof AbsoluteSplitAllocation) {
        categoryIds.push(allocation.categoryId);
        accountIds.push(allocation.defaultAccountId);
        accountIds.push(...allocation.splits.map(s => s.accountId));
      }

      const matchesAccount = !!accountIds.filter(
        id => !!this.ynabStorage.findActiveAccount(id),
      ).length;
      const matchesCategory = !!categoryIds.filter(
        id => !!this.ynabStorage.findActiveCategory(id),
      ).length;

      if (matchesAccount && matchesCategory) {
        used.push(allocation);
      } else {
        unused.push(allocation);
      }
    }

    return {used, unused};
  }

  private async cullUnusedAccountMetadata(
    unused: AccountMetadata[],
  ): Promise<void> {
    const batch = writeBatch(db);

    for (const metadata of unused) {
      if (metadata.id === null) continue;

      batch.delete(doc(db, 'accounts', metadata.id));
    }

    await batch.commit();
  }

  private filterUnusedAccountMetadata(
    metadataList: AccountMetadata[],
  ): FilteredAccountMetadata {
    if (this.ynabStorage.status() !== YnabStorageStatus.READY) {
      return {
        used: metadataList,
        unused: [],
      };
    }

    const used: AccountMetadata[] = [];
    const unused: AccountMetadata[] = [];

    for (const metadata of metadataList) {
      const accountExists = this.ynabStorage.findAccount(metadata.accountId);

      if (accountExists) {
        used.push(metadata);
      } else {
        unused.push(metadata);
      }
    }

    return {used, unused};
  }

  private listenForAccountUpdates(
    forUser: User,
    forBudget: BudgetSummary,
  ): Unsubscribe {
    // Update local copy of accounts' metadata whenever the user's metadata
    // change in the database.
    const accountsQuery = query(
      collection(db, 'accounts'),
      where('userId', '==', forUser.uid),
      where('budgetId', '==', forBudget.id),
    );
    return onSnapshot(accountsQuery, querySnapshot => {
      const accounts = new Map<AccountId, AccountMetadata>();
      querySnapshot.forEach(doc => {
        const account = AccountMetadata.fromSchema(
          doc.id,
          doc.data() as AccountMetadataSchema,
        );
        accounts.set(account.accountId, account);
      });

      this.rawAccountMetadata.set(accounts);
    });
  }

  private listenForSettingsUpdates(forUser: User): Unsubscribe {
    // Keep user settings in sync.
    return onSnapshot(doc(db, 'settings', forUser.uid), docSnapshot => {
      const data = docSnapshot.data();
      if (!data) return;

      this.settingsStorage.reload();
    });
  }

  private listenForMetadataUpdates(forUser: User): Unsubscribe {
    // Keep user metadata in sync.
    return onSnapshot(doc(db, 'users', forUser.uid), docSnapshot => {
      const data = docSnapshot.data();
      if (!data) return;

      this.userMetadata.set(data as UserMetadata);
    });
  }
}

type AccountId = string;

interface FilteredAllocations {
  readonly used: Allocation[];
  readonly unused: Allocation[];
}

interface FilteredAccountMetadata {
  readonly used: AccountMetadata[];
  readonly unused: AccountMetadata[];
}
