import { Card, Stagger, Title } from '../motion-kit';

export function VeilleScreen() {
  return (
    <div className="space-y-6">
      <Title text="Votre" accent="veille" />
      <Stagger>
        <Card className="p-6">Bientôt disponible.</Card>
      </Stagger>
    </div>
  );
}

export function GraphScreen() {
  return (
    <div className="space-y-6">
      <Title text="Le" accent="graph" />
      <Stagger>
        <Card className="p-6">
          Bientôt disponible. En attendant, la{' '}
          <a href="/ui/classic" className="text-forest-700 underline">
            vue classique
          </a>
          .
        </Card>
      </Stagger>
    </div>
  );
}
