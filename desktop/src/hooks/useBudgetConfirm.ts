import { App } from 'antd';
import { useEffect } from 'react';
import { t } from '@web/i18n';
import { setBudgetConfirm } from '../lib/budget-fetch-desktop';

/** Shows the "AI budget reached, continue?" question as an in-app dialog. */
export function useBudgetConfirm() {
  const { modal } = App.useApp();
  useEffect(() => {
    setBudgetConfirm(async () =>
      modal.confirm({ title: t.aiUsage.budget.reached, content: t.aiUsage.budget.confirm }),
    );
    return () => setBudgetConfirm(null);
  }, [modal]);
}
